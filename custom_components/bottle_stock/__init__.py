"""Bottle Stock: count the bottles left of each Grainfather beer on serve."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers import device_registry as dr

from .const import (
    CARD_FILENAME,
    CARD_URL_BASE,
    CONF_DEFAULT_STOCK,
    DEFAULT_STOCK,
    DOMAIN,
    PLATFORMS,
)
from .manager import BottleStockManager

type BottleStockConfigEntry = ConfigEntry[BottleStockManager]

_CARD_PATH = Path(__file__).parent / "www" / CARD_FILENAME
_CARD_REGISTERED_KEY = f"{DOMAIN}_card_registered"


async def async_setup_entry(hass: HomeAssistant, entry: BottleStockConfigEntry) -> bool:
    default_stock = int(
        entry.options.get(
            CONF_DEFAULT_STOCK, entry.data.get(CONF_DEFAULT_STOCK, DEFAULT_STOCK)
        )
    )
    manager = BottleStockManager(hass, default_stock)
    await manager.async_load()
    entry.runtime_data = manager

    await _async_register_card(hass)
    # Platforms first, so beers found by the initial scan get entities.
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    manager.async_start()
    entry.async_on_unload(manager.async_stop)
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))
    return True


async def async_unload_entry(
    hass: HomeAssistant, entry: BottleStockConfigEntry
) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        await entry.runtime_data.async_flush()
    return unloaded


async def _async_options_updated(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def async_remove_config_entry_device(
    hass: HomeAssistant, entry: BottleStockConfigEntry, device: dr.DeviceEntry
) -> bool:
    """Let the user delete a beer from its device page."""
    for domain, key in device.identifiers:
        if domain == DOMAIN:
            entry.runtime_data.async_remove(key)
    return True


async def _async_register_card(hass: HomeAssistant) -> None:
    """Serve the Lovelace card and load it on every dashboard."""
    if hass.data.get(_CARD_REGISTERED_KEY):
        return
    # Imported here so tests can run without the frontend.
    from homeassistant.components.frontend import add_extra_js_url
    from homeassistant.components.http import StaticPathConfig

    url = f"{CARD_URL_BASE}/{CARD_FILENAME}"
    digest = await hass.async_add_executor_job(
        lambda: sha256(_CARD_PATH.read_bytes()).hexdigest()[:16]
    )
    await hass.http.async_register_static_paths(
        [StaticPathConfig(url, str(_CARD_PATH), cache_headers=False)]
    )
    add_extra_js_url(hass, f"{url}?v={digest}")
    hass.data[_CARD_REGISTERED_KEY] = True
