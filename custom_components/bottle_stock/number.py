"""Bottle count number entities: one per beer and size, plus a total per size."""

from __future__ import annotations

from typing import Any

import voluptuous as vol
from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_platform
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import BottleStockConfigEntry
from .const import (
    ATTR_AMOUNT,
    DOMAIN,
    ENTITY_TYPE,
    ENTITY_TYPE_ATTR,
    ENTITY_TYPE_TOTAL,
    MAX_STOCK,
    SERVICE_ADJUST,
    SIGNAL_BEER_ADDED,
    SIGNAL_BEER_UPDATED,
    SIGNAL_TOTAL_UPDATED,
    SIZES,
)
from .manager import Beer, BottleStockManager


async def async_setup_entry(
    hass: HomeAssistant,
    entry: BottleStockConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    manager = entry.runtime_data
    async_add_entities(
        [
            *(BottleStockTotalNumber(manager, size) for size in SIZES),
            *(
                BottleStockNumber(manager, beer, size)
                for beer in manager.beers.values()
                for size in SIZES
            ),
        ]
    )

    @callback
    def _beer_added(beer: Beer) -> None:
        async_add_entities([BottleStockNumber(manager, beer, size) for size in SIZES])

    entry.async_on_unload(
        async_dispatcher_connect(hass, SIGNAL_BEER_ADDED, _beer_added)
    )

    platform = entity_platform.async_get_current_platform()
    platform.async_register_entity_service(
        SERVICE_ADJUST,
        {
            vol.Required(ATTR_AMOUNT): vol.All(
                vol.Coerce(int), vol.Range(-MAX_STOCK, MAX_STOCK)
            )
        },
        "async_adjust",
    )


class BottleStockNumber(NumberEntity):
    """Bottles left of one beer in one size."""

    _attr_has_entity_name = True
    _attr_translation_key = "bottles"
    _attr_should_poll = False
    _attr_mode = NumberMode.BOX
    _attr_native_min_value = 0
    _attr_native_max_value = MAX_STOCK
    _attr_native_step = 1
    _attr_icon = "mdi:bottle-wine"

    def __init__(self, manager: BottleStockManager, beer: Beer, size: str) -> None:
        self._manager = manager
        self._key = beer.key
        self._size = size
        self._attr_unique_id = f"beer_{beer.key}_{size}"
        self._attr_translation_placeholders = {"size": size}
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, beer.key)},
            name=beer.name,
            manufacturer="Bottle Stock",
            model="Bottled beer",
            entry_type=DeviceEntryType.SERVICE,
        )

    @property
    def _beer(self) -> Beer | None:
        return self._manager.beers.get(self._key)

    @property
    def available(self) -> bool:
        return self._beer is not None

    @property
    def native_value(self) -> float | None:
        beer = self._beer
        return beer.stocks.get(self._size, 0) if beer else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        beer = self._beer
        if beer is None:
            return {ENTITY_TYPE_ATTR: ENTITY_TYPE, "size": self._size}
        main = self._size == self._manager.main_size
        return {
            ENTITY_TYPE_ATTR: ENTITY_TYPE,
            "size": self._size,
            "main_size": self._manager.main_size,
            "beer_name": beer.name,
            "batch_number": beer.batch_number,
            "brew_session_id": beer.key,
            "active": beer.active,
            "serving": beer.serving,
            "abv": beer.abv,
            "cap_color": beer.cap_color,
            "cap_color_hex": beer.cap_color_hex,
            "status": beer.last_status,
            "source_entity_id": beer.source_entity_id,
            # Only the main size starts full; "Full" on the card resets to this.
            "default_stock": self._manager.default_stock if main else 0,
        }

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(
            async_dispatcher_connect(
                self.hass,
                SIGNAL_BEER_UPDATED.format(self._key),
                self.async_write_ha_state,
            )
        )

    async def async_set_native_value(self, value: float) -> None:
        self._manager.async_set_stock(self._key, self._size, int(value))

    async def async_adjust(self, amount: int) -> None:
        self._manager.async_adjust_stock(self._key, self._size, amount)


class BottleStockTotalNumber(NumberEntity):
    """Every bottle of one size you own, full or empty. Set from the Empties tile."""

    _attr_has_entity_name = False
    _attr_should_poll = False
    _attr_mode = NumberMode.BOX
    _attr_native_min_value = 0
    _attr_native_max_value = MAX_STOCK
    _attr_native_step = 1
    _attr_icon = "mdi:bottle-wine-outline"

    def __init__(self, manager: BottleStockManager, size: str) -> None:
        self._manager = manager
        self._size = size
        self._attr_name = f"Bottle Stock total {size} ml bottles"
        self._attr_unique_id = f"total_bottles_{size}"

    @property
    def native_value(self) -> float:
        return self._manager.totals.get(self._size, 0)

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {
            ENTITY_TYPE_ATTR: ENTITY_TYPE_TOTAL,
            "size": self._size,
            "full_bottles": self._manager.full_bottles(self._size),
            "empty_bottles": self._manager.empty_bottles(self._size),
        }

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(
            async_dispatcher_connect(
                self.hass, SIGNAL_TOTAL_UPDATED, self.async_write_ha_state
            )
        )

    async def async_set_native_value(self, value: float) -> None:
        self._manager.async_set_total(self._size, int(value))

    async def async_adjust(self, amount: int) -> None:
        self._manager.async_set_total(
            self._size, self._manager.totals.get(self._size, 0) + amount
        )
