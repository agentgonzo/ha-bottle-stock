"""Bottle count number entities: one per beer, plus the total you own."""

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
            BottleStockTotalNumber(manager),
            *(BottleStockNumber(manager, beer) for beer in manager.beers.values()),
        ]
    )

    @callback
    def _beer_added(beer: Beer) -> None:
        async_add_entities([BottleStockNumber(manager, beer)])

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
    """Bottles left of one beer."""

    _attr_has_entity_name = True
    _attr_translation_key = "bottles"
    _attr_should_poll = False
    _attr_mode = NumberMode.BOX
    _attr_native_min_value = 0
    _attr_native_max_value = MAX_STOCK
    _attr_native_step = 1
    _attr_icon = "mdi:bottle-wine"

    def __init__(self, manager: BottleStockManager, beer: Beer) -> None:
        self._manager = manager
        self._key = beer.key
        self._attr_unique_id = f"beer_{beer.key}"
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
        return beer.stock if beer else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        beer = self._beer
        if beer is None:
            return {ENTITY_TYPE_ATTR: ENTITY_TYPE}
        return {
            ENTITY_TYPE_ATTR: ENTITY_TYPE,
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
            "default_stock": self._manager.default_stock,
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
        self._manager.async_set_stock(self._key, int(value))

    async def async_adjust(self, amount: int) -> None:
        self._manager.async_adjust_stock(self._key, amount)


class BottleStockTotalNumber(NumberEntity):
    """Every bottle you own, full or empty. The card's Empties tile sets it."""

    _attr_has_entity_name = False
    _attr_name = "Bottle Stock total bottles"
    _attr_unique_id = "total_bottles"
    _attr_should_poll = False
    _attr_mode = NumberMode.BOX
    _attr_native_min_value = 0
    _attr_native_max_value = MAX_STOCK
    _attr_native_step = 1
    _attr_icon = "mdi:bottle-wine-outline"

    def __init__(self, manager: BottleStockManager) -> None:
        self._manager = manager

    @property
    def native_value(self) -> float:
        return self._manager.total_bottles

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {
            ENTITY_TYPE_ATTR: ENTITY_TYPE_TOTAL,
            "full_bottles": self._manager.full_bottles,
            "empty_bottles": self._manager.empty_bottles,
        }

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(
            async_dispatcher_connect(
                self.hass, SIGNAL_TOTAL_UPDATED, self.async_write_ha_state
            )
        )

    async def async_set_native_value(self, value: float) -> None:
        self._manager.async_set_total(int(value))

    async def async_adjust(self, amount: int) -> None:
        self._manager.async_set_total(self._manager.total_bottles + amount)
