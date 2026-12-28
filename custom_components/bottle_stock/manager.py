"""Track bottled beers and their stock, fed by Grainfather brew session sensors."""

from __future__ import annotations

import logging
import re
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
    DEFAULT_MAIN_SIZE,
    MAX_STOCK,
    SERVING_STATUS,
    SIGNAL_BEER_ADDED,
    SIGNAL_BEER_UPDATED,
    SIGNAL_TOTAL_UPDATED,
    SIZES,
    SOURCE_ENTITY_TYPE,
    SOURCE_ENTITY_TYPE_ATTR,
    STORAGE_KEY,
    STORAGE_VERSION,
    TRACKED_STATUSES,
)

_LOGGER = logging.getLogger(__name__)
_SAVE_DELAY = 1  # seconds; taps arrive in bursts


@dataclass
class Beer:
    """One bottled beer, keyed by its Grainfather brew session ID."""

    key: str
    name: str
    # Bottles left per size ("500", "330"). A size at 0 is simply not in use.
    stocks: dict[str, int]
    batch_number: int | None = None
    source_entity_id: str | None = None
    last_status: str | None = None
    abv: float | None = None
    cap_color: str | None = None
    cap_color_hex: str | None = None
    created_at: str = field(default_factory=lambda: dt_util.utcnow().isoformat())
    # Runtime only: true while the source sensor reports conditioning or
    # serving. Not persisted, so a beer moved on while Home Assistant was down
    # does not linger on the card.
    active: bool = field(default=False, compare=False)

    @property
    def stock(self) -> int:
        """Bottles left of every size."""
        return sum(self.stocks.values())

    @property
    def serving(self) -> bool:
        return self.active and self.last_status == SERVING_STATUS

    def to_store(self) -> dict[str, Any]:
        data = asdict(self)
        data.pop("active")
        return data


@dataclass(frozen=True)
class SourceBeer:
    """What a Grainfather Batch Number sensor says about a beer."""

    key: str
    name: str
    status: str
    batch_number: int | None
    entity_id: str
    cap_color: str | None = None
    cap_color_hex: str | None = None

    @property
    def active(self) -> bool:
        return self.status in TRACKED_STATUSES

    @property
    def abv_entity_id(self) -> str | None:
        """Grainfather's ABV sensor for the same brew session."""
        if not self.entity_id.endswith(_BATCH_NUMBER_SUFFIX):
            return None
        return self.entity_id[: -len(_BATCH_NUMBER_SUFFIX)] + "_abv"


_BATCH_NUMBER_SUFFIX = "_batch_number"
_BATCH_NUMBER_IN_NAME = re.compile(r"\s*#\d+\b")


def clean_name(name: str) -> str:
    """Drop "#12"-style batch numbers from a beer name, as the On Tap card does."""
    stripped = re.sub(r"\s{2,}", " ", _BATCH_NUMBER_IN_NAME.sub("", name)).strip()
    return stripped or name


def parse_abv(state: State | None) -> float | None:
    if state is None:
        return None
    try:
        return round(float(state.state), 1)
    except (TypeError, ValueError):
        return None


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
    name = clean_name(
        str(attrs.get("session_name") or attrs.get("recipe_name") or "").strip()
    ) or (f"Batch {batch_number}" if batch_number else f"Beer {session_id}")
    cap_color = attrs.get("cap_color") or None
    cap_color_hex = attrs.get("cap_color_hex") or None
    return SourceBeer(
        key=str(session_id),
        name=name,
        status=str(attrs.get("status") or "").lower(),
        batch_number=batch_number,
        entity_id=state.entity_id,
        cap_color=str(cap_color) if cap_color else None,
        cap_color_hex=str(cap_color_hex) if cap_color_hex else None,
    )


class BottleStockManager:
    """Owns the beer list, persists it, and listens for beers being bottled."""

    def __init__(
        self,
        hass: HomeAssistant,
        default_stock: int,
        main_size: str = DEFAULT_MAIN_SIZE,
    ) -> None:
        self.hass = hass
        self.default_stock = default_stock
        # New beers start with default_stock bottles of this size.
        self.main_size = main_size if main_size in SIZES else DEFAULT_MAIN_SIZE
        self.beers: dict[str, Beer] = {}
        # Beers whose device the user deleted while tracked. They are not
        # re-created until the source leaves conditioning/serving and returns.
        self._dismissed: set[str] = set()
        # Every bottle you own per size, full or empty. 0 means not set yet.
        self.totals: dict[str, int] = dict.fromkeys(SIZES, 0)
        self._store: Store[dict[str, Any]] = Store(hass, STORAGE_VERSION, STORAGE_KEY)
        self._unsub: Any = None

    async def async_load(self) -> None:
        data = await self._store.async_load() or {}
        for raw in data.get("beers", []):
            raw = dict(raw)
            # Before 0.4 a beer had one count; it becomes the main size.
            if "stock" in raw:
                raw.setdefault("stocks", {self.main_size: raw.pop("stock")})
            try:
                raw["stocks"] = self._sized(raw.get("stocks") or {})
                beer = Beer(**raw)
            except (TypeError, ValueError):
                _LOGGER.warning("Skipping unreadable stored beer: %s", raw)
                continue
            self.beers[beer.key] = beer
        self._dismissed = set(data.get("dismissed", []))
        totals = data.get("totals")
        if totals is None:
            totals = {self.main_size: data.get("total_bottles", 0)}
        self.totals = self._sized(totals)

    @staticmethod
    def _sized(values: dict[str, Any]) -> dict[str, int]:
        return {size: int(values.get(size, 0) or 0) for size in SIZES}

    @callback
    def async_start(self) -> None:
        """Listen for source changes and pick up beers already bottled."""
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
        entity_id = event.data["entity_id"]
        new_state = event.data["new_state"]
        if new_state is None:
            self._async_source_removed(entity_id)
            return
        if entity_id.endswith("_abv"):
            self._async_abv_changed(entity_id, new_state)
            return
        self._async_apply_source(parse_source_state(new_state))

    @callback
    def _async_abv_changed(self, entity_id: str, state: State) -> None:
        for beer in self.beers.values():
            source = beer.source_entity_id or ""
            if not source.endswith(_BATCH_NUMBER_SUFFIX):
                continue
            if source[: -len(_BATCH_NUMBER_SUFFIX)] + "_abv" != entity_id:
                continue
            abv = parse_abv(state)
            if abv is not None and abv != beer.abv:
                beer.abv = abv
                self._schedule_save()
                self._notify(beer)

    @callback
    def _async_source_removed(self, entity_id: str) -> None:
        # Grainfather drops a session's entities when it stops reporting it,
        # e.g. after it is completed. Take the beer off the card but keep it.
        for beer in self.beers.values():
            if beer.source_entity_id == entity_id and beer.active:
                beer.active = False
                self._notify(beer)

    @callback
    def _async_apply_source(self, source: SourceBeer | None) -> None:
        if source is None:
            return
        active = source.active
        beer = self.beers.get(source.key)
        abv_entity_id = source.abv_entity_id
        abv = parse_abv(self.hass.states.get(abv_entity_id)) if abv_entity_id else None

        if beer is None:
            if not active:
                self._dismissed.discard(source.key)
                return
            if source.key in self._dismissed:
                return
            beer = Beer(
                key=source.key,
                name=source.name,
                stocks={
                    size: self.default_stock if size == self.main_size else 0
                    for size in SIZES
                },
                batch_number=source.batch_number,
                source_entity_id=source.entity_id,
                last_status=source.status,
                abv=abv,
                cap_color=source.cap_color,
                cap_color_hex=source.cap_color_hex,
                active=True,
            )
            self.beers[beer.key] = beer
            self._schedule_save()
            _LOGGER.info("Tracking bottles of %s (%s)", beer.name, beer.stock)
            async_dispatcher_send(self.hass, SIGNAL_BEER_ADDED, beer)
            async_dispatcher_send(self.hass, SIGNAL_TOTAL_UPDATED)
            return

        changed = (
            beer.name != source.name
            or beer.batch_number != source.batch_number
            or beer.source_entity_id != source.entity_id
            or beer.last_status != source.status
            or beer.cap_color != source.cap_color
            or beer.cap_color_hex != source.cap_color_hex
            or (abv is not None and beer.abv != abv)
        )
        if changed:
            beer.name = source.name
            beer.batch_number = source.batch_number
            beer.source_entity_id = source.entity_id
            beer.last_status = source.status
            beer.cap_color = source.cap_color
            beer.cap_color_hex = source.cap_color_hex
            if abv is not None:
                beer.abv = abv
            self._schedule_save()
        if changed or beer.active != active:
            beer.active = active
            self._notify(beer)

    @callback
    def async_set_stock(self, key: str, size: str, value: int) -> Beer:
        beer = self.beers[key]
        value = max(0, min(MAX_STOCK, int(value)))
        if value != beer.stocks.get(size, 0):
            beer.stocks[size] = value
            self._schedule_save()
            self._notify(beer)
        return beer

    @callback
    def async_adjust_stock(self, key: str, size: str, amount: int) -> Beer:
        current = self.beers[key].stocks.get(size, 0)
        return self.async_set_stock(key, size, current + int(amount))

    @callback
    def async_remove(self, key: str) -> None:
        beer = self.beers.pop(key, None)
        if beer is None:
            return
        if beer.active:
            self._dismissed.add(key)
        self._schedule_save()
        async_dispatcher_send(self.hass, SIGNAL_TOTAL_UPDATED)

    def full_bottles(self, size: str) -> int:
        """Full bottles of a size on the card (conditioning or serving beers)."""
        return sum(
            beer.stocks.get(size, 0) for beer in self.beers.values() if beer.active
        )

    def empty_bottles(self, size: str) -> int:
        return self.totals.get(size, 0) - self.full_bottles(size)

    @callback
    def async_set_total(self, size: str, value: int) -> None:
        value = max(0, min(MAX_STOCK, int(value)))
        if value != self.totals.get(size, 0):
            self.totals[size] = value
            self._schedule_save()
            async_dispatcher_send(self.hass, SIGNAL_TOTAL_UPDATED)

    @callback
    def _notify(self, beer: Beer) -> None:
        async_dispatcher_send(self.hass, SIGNAL_BEER_UPDATED.format(beer.key))
        # Empties are derived from the beers' counts.
        async_dispatcher_send(self.hass, SIGNAL_TOTAL_UPDATED)

    @callback
    def _schedule_save(self) -> None:
        self._store.async_delay_save(self._data_to_save, _SAVE_DELAY)

    @callback
    def _data_to_save(self) -> dict[str, Any]:
        return {
            "beers": [beer.to_store() for beer in self.beers.values()],
            "dismissed": sorted(self._dismissed),
            "totals": dict(self.totals),
        }

    async def async_flush(self) -> None:
        """Write pending changes now (used on unload)."""
        await self._store.async_save(self._data_to_save())
