"""Track bottled beers and their stock, fed by Grainfather brew session sensors."""

from __future__ import annotations

import logging
from dataclasses import asdict, dataclass, field
from typing import Any

from homeassistant.const import EVENT_STATE_CHANGED
from homeassistant.core import (
    Event,
    EventStateChangedData,
    HomeAssistant,
    State,
    callback,
)
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .const import (
    MAX_STOCK,
    SERVING_STATUS,
    SIGNAL_BEER_ADDED,
    SIGNAL_BEER_UPDATED,
    SOURCE_ENTITY_TYPE,
    SOURCE_ENTITY_TYPE_ATTR,
    STORAGE_KEY,
    STORAGE_VERSION,
)

_LOGGER = logging.getLogger(__name__)
_SAVE_DELAY = 1  # seconds; taps arrive in bursts


@dataclass
class Beer:
    """One bottled beer, keyed by its Grainfather brew session ID."""

    key: str
    name: str
    stock: int
    batch_number: int | None = None
    source_entity_id: str | None = None
    last_status: str | None = None
    created_at: str = field(default_factory=lambda: dt_util.utcnow().isoformat())
    # Runtime only: true while the source sensor currently reports "serving".
    # Not persisted, so a beer moved on while Home Assistant was down does not
    # linger on the card.
    serving: bool = field(default=False, compare=False)

    def to_store(self) -> dict[str, Any]:
        data = asdict(self)
        data.pop("serving")
        return data


@dataclass(frozen=True)
class SourceBeer:
    """What a Grainfather Batch Number sensor says about a beer."""

    key: str
    name: str
    status: str
    batch_number: int | None
    entity_id: str


def parse_source_state(state: State | None) -> SourceBeer | None:
    """Read a beer from a Grainfather Batch Number sensor, or None."""
    if state is None or state.domain != "sensor":
        return None
    attrs = state.attributes
    if attrs.get(SOURCE_ENTITY_TYPE_ATTR) != SOURCE_ENTITY_TYPE:
        return None
    session_id = attrs.get("brew_session_id")
    if session_id in (None, ""):
        return None
    batch_number = attrs.get("batch_number")
    try:
        batch_number = int(batch_number) if batch_number not in (None, "") else None
    except (TypeError, ValueError):
        batch_number = None
    if batch_number == 0:
        batch_number = None
    name = str(attrs.get("session_name") or attrs.get("recipe_name") or "").strip() or (
        f"Batch {batch_number}" if batch_number else f"Beer {session_id}"
    )
    return SourceBeer(
        key=str(session_id),
        name=name,
        status=str(attrs.get("status") or "").lower(),
        batch_number=batch_number,
        entity_id=state.entity_id,
    )


class BottleStockManager:
    """Owns the beer list, persists it, and listens for beers going on serve."""

    def __init__(self, hass: HomeAssistant, default_stock: int) -> None:
        self.hass = hass
        self.default_stock = default_stock
        self.beers: dict[str, Beer] = {}
        # Beers whose device the user deleted while serving. They are not
        # re-created until the source leaves "serving" and comes back.
        self._dismissed: set[str] = set()
        self._store: Store[dict[str, Any]] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self._unsub: Any = None

    async def async_load(self) -> None:
        data = await self._store.async_load() or {}
        for raw in data.get("beers", []):
            try:
                beer = Beer(**raw)
            except TypeError:
                _LOGGER.warning("Skipping unreadable stored beer: %s", raw)
                continue
            self.beers[beer.key] = beer
        self._dismissed = set(data.get("dismissed", []))

    @callback
    def async_start(self) -> None:
        """Listen for source changes and pick up beers already serving."""
        self._unsub = self.hass.bus.async_listen(
            EVENT_STATE_CHANGED, self._async_state_changed
        )
        for state in self.hass.states.async_all("sensor"):
            self._async_apply_source(parse_source_state(state))

    @callback
    def async_stop(self) -> None:
        if self._unsub is not None:
            self._unsub()
            self._unsub = None

    @callback
    def _async_state_changed(self, event: Event[EventStateChangedData]) -> None:
        new_state = event.data["new_state"]
        if new_state is None:
            self._async_source_removed(event.data["entity_id"])
            return
        self._async_apply_source(parse_source_state(new_state))

    @callback
    def _async_source_removed(self, entity_id: str) -> None:
        # Grainfather drops a session's entities when it stops reporting it,
        # e.g. after it is completed. Take the beer off the card but keep it.
        for beer in self.beers.values():
            if beer.source_entity_id == entity_id and beer.serving:
                beer.serving = False
                self._notify(beer)

    @callback
    def _async_apply_source(self, source: SourceBeer | None) -> None:
        if source is None:
            return
        serving = source.status == SERVING_STATUS
        beer = self.beers.get(source.key)

        if beer is None:
            if not serving:
                self._dismissed.discard(source.key)
                return
            if source.key in self._dismissed:
                return
            beer = Beer(
                key=source.key,
                name=source.name,
                stock=self.default_stock,
                batch_number=source.batch_number,
                source_entity_id=source.entity_id,
                last_status=source.status,
                serving=True,
            )
            self.beers[beer.key] = beer
            self._schedule_save()
            _LOGGER.info("Tracking bottles of %s (%s)", beer.name, beer.stock)
            async_dispatcher_send(self.hass, SIGNAL_BEER_ADDED, beer)
            return

        changed = (
            beer.name != source.name
            or beer.batch_number != source.batch_number
            or beer.source_entity_id != source.entity_id
            or beer.last_status != source.status
        )
        if changed:
            beer.name = source.name
            beer.batch_number = source.batch_number
            beer.source_entity_id = source.entity_id
            beer.last_status = source.status
            self._schedule_save()
        if changed or beer.serving != serving:
            beer.serving = serving
            self._notify(beer)

    @callback
    def async_set_stock(self, key: str, value: int) -> Beer:
        beer = self.beers[key]
        value = max(0, min(MAX_STOCK, int(value)))
        if value != beer.stock:
            beer.stock = value
            self._schedule_save()
            self._notify(beer)
        return beer

    @callback
    def async_adjust_stock(self, key: str, amount: int) -> Beer:
        return self.async_set_stock(key, self.beers[key].stock + int(amount))

    @callback
    def async_remove(self, key: str) -> None:
        beer = self.beers.pop(key, None)
        if beer is None:
            return
        if beer.serving:
            self._dismissed.add(key)
        self._schedule_save()

    @callback
    def _notify(self, beer: Beer) -> None:
        async_dispatcher_send(self.hass, SIGNAL_BEER_UPDATED.format(beer.key))

    @callback
    def _schedule_save(self) -> None:
        self._store.async_delay_save(self._data_to_save, _SAVE_DELAY)

    @callback
    def _data_to_save(self) -> dict[str, Any]:
        return {
            "beers": [beer.to_store() for beer in self.beers.values()],
            "dismissed": sorted(self._dismissed),
        }

    async def async_flush(self) -> None:
        """Write pending changes now (used on unload)."""
        await self._store.async_save(self._data_to_save())
