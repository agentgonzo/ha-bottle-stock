import asyncio

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.bottle_stock.const import CONF_DEFAULT_STOCK, DOMAIN

SOURCE = "sensor.grainfather_pale_ale_batch_number"
TOTAL = "number.bottle_stock_total_500_ml_bottles"
TOTAL_330 = "number.bottle_stock_total_330_ml_bottles"


def _set_source(
    hass,
    status,
    session_id=101,
    name="Pale Ale",
    batch=12,
    entity=SOURCE,
    **extra,
):
    hass.states.async_set(
        entity,
        str(batch),
        {
            "grainfather_entity_type": "brew_session",
            "brew_session_id": session_id,
            "batch_number": batch,
            "session_name": name,
            "status": status,
            **extra,
        },
    )


async def _setup(hass, default_stock=40, options=None):
    entry = MockConfigEntry(
        domain=DOMAIN,
        data={CONF_DEFAULT_STOCK: default_stock},
        options=options or {},
    )
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


def _bottle_entity(hass, session_id=101, size="500"):
    registry = er.async_get(hass)
    return registry.async_get_entity_id("number", DOMAIN, f"beer_{session_id}_{size}")


async def test_beer_moved_to_serving_gets_default_stock(hass: HomeAssistant):
    _set_source(hass, "fermenting")
    await _setup(hass)
    assert _bottle_entity(hass) is None

    _set_source(hass, "serving")
    await hass.async_block_till_done()

    entity_id = _bottle_entity(hass)
    assert entity_id == "number.pale_ale_500_ml_bottles"
    state = hass.states.get(entity_id)
    assert state.state == "40"
    assert state.attributes["bottle_stock_entity_type"] == "beer"
    assert state.attributes["serving"] is True
    assert state.attributes["beer_name"] == "Pale Ale"
    assert state.attributes["batch_number"] == 12


async def test_beer_already_serving_at_startup_is_tracked(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass, default_stock=24)
    assert hass.states.get(_bottle_entity(hass)).state == "24"


async def test_options_default_stock_wins(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass, default_stock=24, options={CONF_DEFAULT_STOCK: 12})
    assert hass.states.get(_bottle_entity(hass)).state == "12"


async def test_other_sensors_are_ignored(hass: HomeAssistant):
    hass.states.async_set("sensor.other", "1", {"status": "serving"})
    hass.states.async_set(
        "sensor.grainfather_pale_ale_style",
        "IPA",
        {"grainfather_entity_type": "something_else", "status": "serving"},
    )
    await _setup(hass)
    entries = er.async_entries_for_config_entry(
        er.async_get(hass), hass.config_entries.async_entries(DOMAIN)[0].entry_id
    )
    assert sorted(e.entity_id for e in entries) == sorted([TOTAL, TOTAL_330])


async def test_adjust_and_set(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass)
    entity_id = _bottle_entity(hass)

    for _ in range(3):
        await hass.services.async_call(
            DOMAIN, "adjust", {"entity_id": entity_id, "amount": -1}, blocking=True
        )
    assert hass.states.get(entity_id).state == "37"

    await hass.services.async_call(
        DOMAIN, "adjust", {"entity_id": entity_id, "amount": 1}, blocking=True
    )
    assert hass.states.get(entity_id).state == "38"

    await hass.services.async_call(
        "number", "set_value", {"entity_id": entity_id, "value": 2}, blocking=True
    )
    await hass.services.async_call(
        DOMAIN, "adjust", {"entity_id": entity_id, "amount": -5}, blocking=True
    )
    assert hass.states.get(entity_id).state == "0"


async def test_leaving_serving_keeps_stock_and_returning_does_not_reset(
    hass: HomeAssistant,
):
    _set_source(hass, "serving")
    await _setup(hass)
    entity_id = _bottle_entity(hass)
    await hass.services.async_call(
        "number", "set_value", {"entity_id": entity_id, "value": 7}, blocking=True
    )

    _set_source(hass, "completed")
    await hass.async_block_till_done()
    state = hass.states.get(entity_id)
    assert state.attributes["serving"] is False
    assert state.attributes["status"] == "completed"
    assert state.state == "7"

    _set_source(hass, "serving")
    await hass.async_block_till_done()
    state = hass.states.get(entity_id)
    assert state.attributes["serving"] is True
    assert state.state == "7"


async def test_source_removed_takes_beer_off_serve(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass)
    entity_id = _bottle_entity(hass)

    hass.states.async_remove(SOURCE)
    await hass.async_block_till_done()
    assert hass.states.get(entity_id).attributes["serving"] is False


async def test_stock_survives_restart_and_serving_waits_for_source(
    hass: HomeAssistant, hass_storage
):
    _set_source(hass, "serving")
    entry = await _setup(hass)
    entity_id = _bottle_entity(hass)
    await hass.services.async_call(
        DOMAIN, "adjust", {"entity_id": entity_id, "amount": -10}, blocking=True
    )
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    assert hass_storage[DOMAIN]["data"]["beers"][0]["stocks"]["500"] == 30

    hass.states.async_remove(SOURCE)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    state = hass.states.get(entity_id)
    assert state.state == "30"
    assert state.attributes["serving"] is False

    _set_source(hass, "serving")
    await hass.async_block_till_done()
    state = hass.states.get(entity_id)
    assert state.state == "30"
    assert state.attributes["serving"] is True


async def test_stock_changes_are_saved(hass: HomeAssistant, hass_storage, monkeypatch):
    monkeypatch.setattr("custom_components.bottle_stock.manager._SAVE_DELAY", 0)
    _set_source(hass, "serving")
    await _setup(hass)
    await hass.services.async_call(
        DOMAIN,
        "adjust",
        {"entity_id": _bottle_entity(hass), "amount": -1},
        blocking=True,
    )
    await asyncio.sleep(0.05)
    await hass.async_block_till_done()
    assert hass_storage[DOMAIN]["data"]["beers"][0]["stocks"]["500"] == 39


async def test_deleting_device_is_not_undone_while_serving(hass: HomeAssistant):
    _set_source(hass, "serving")
    entry = await _setup(hass)
    device = dr.async_get(hass).async_get_device(identifiers={(DOMAIN, "101")})
    assert device is not None

    from custom_components.bottle_stock import async_remove_config_entry_device

    assert await async_remove_config_entry_device(hass, entry, device)
    dr.async_get(hass).async_remove_device(device.id)
    await hass.async_block_till_done()

    _set_source(hass, "serving", name="Pale Ale v2")
    await hass.async_block_till_done()
    assert "101" not in entry.runtime_data.beers

    # Off serve and back again: it's a new pour, so track it again.
    _set_source(hass, "completed")
    _set_source(hass, "serving")
    await hass.async_block_till_done()
    assert entry.runtime_data.beers["101"].stock == 40


async def test_name_change_follows_source(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass)
    _set_source(hass, "serving", name="Hazy Pale")
    await hass.async_block_till_done()
    assert hass.states.get(_bottle_entity(hass)).attributes["beer_name"] == "Hazy Pale"


async def test_config_and_options_flow(hass: HomeAssistant):
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": "user"}
    )
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_DEFAULT_STOCK: 30}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"] == {CONF_DEFAULT_STOCK: 30, "main_size": "500"}
    await hass.async_block_till_done()
    entry = hass.config_entries.async_entries(DOMAIN)[0]
    assert entry.state is ConfigEntryState.LOADED

    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(
        result["flow_id"], {CONF_DEFAULT_STOCK: 20}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    await hass.async_block_till_done()
    assert entry.runtime_data.default_stock == 20

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": "user"}
    )
    assert result["type"] is FlowResultType.ABORT


async def test_conditioning_beer_is_tracked_and_shown(hass: HomeAssistant):
    await _setup(hass)
    _set_source(hass, "conditioning")
    await hass.async_block_till_done()
    state = hass.states.get(_bottle_entity(hass))
    assert state.state == "40"
    assert state.attributes["active"] is True
    assert state.attributes["serving"] is False

    _set_source(hass, "serving")
    await hass.async_block_till_done()
    state = hass.states.get(_bottle_entity(hass))
    assert state.attributes["active"] is True
    assert state.attributes["serving"] is True

    _set_source(hass, "completed")
    await hass.async_block_till_done()
    assert hass.states.get(_bottle_entity(hass)).attributes["active"] is False


async def test_batch_number_is_stripped_from_name(hass: HomeAssistant):
    _set_source(hass, "serving", name="Pale Ale #12")
    await _setup(hass)
    assert hass.states.get(_bottle_entity(hass)).attributes["beer_name"] == "Pale Ale"


async def test_abv_comes_from_grainfather_abv_sensor(hass: HomeAssistant):
    hass.states.async_set("sensor.grainfather_pale_ale_abv", "5.24")
    _set_source(hass, "serving")
    await _setup(hass)
    entity_id = _bottle_entity(hass)
    assert hass.states.get(entity_id).attributes["abv"] == 5.2

    hass.states.async_set("sensor.grainfather_pale_ale_abv", "5.6")
    await hass.async_block_till_done()
    assert hass.states.get(entity_id).attributes["abv"] == 5.6

    hass.states.async_set("sensor.grainfather_pale_ale_abv", "unknown")
    await hass.async_block_till_done()
    assert hass.states.get(entity_id).attributes["abv"] == 5.6


async def test_cap_color_follows_grainfather(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass)
    entity_id = _bottle_entity(hass)
    assert hass.states.get(entity_id).attributes["cap_color_hex"] is None

    _set_source(hass, "serving", cap_color="red", cap_color_hex="#e53935")
    await hass.async_block_till_done()
    attrs = hass.states.get(entity_id).attributes
    assert attrs["cap_color"] == "red"
    assert attrs["cap_color_hex"] == "#e53935"


async def test_total_bottles_and_empties(
    hass: HomeAssistant, hass_storage, monkeypatch
):
    monkeypatch.setattr("custom_components.bottle_stock.manager._SAVE_DELAY", 0)
    _set_source(hass, "serving")
    _set_source(
        hass,
        "fermenting",
        session_id=102,
        name="Stout",
        entity="sensor.gf_stout_batch_number",
    )
    await _setup(hass)
    state = hass.states.get(TOTAL)
    assert state.state == "0"
    assert state.attributes["bottle_stock_entity_type"] == "total"
    assert state.attributes["full_bottles"] == 40

    await hass.services.async_call(
        "number", "set_value", {"entity_id": TOTAL, "value": 140}, blocking=True
    )
    await hass.services.async_call(
        DOMAIN,
        "adjust",
        {"entity_id": _bottle_entity(hass), "amount": -3},
        blocking=True,
    )
    await hass.async_block_till_done()
    state = hass.states.get(TOTAL)
    assert state.state == "140"
    assert state.attributes["full_bottles"] == 37
    assert state.attributes["empty_bottles"] == 103

    # A second beer going on serve takes bottles from the empties.
    _set_source(
        hass,
        "serving",
        session_id=102,
        name="Stout",
        entity="sensor.gf_stout_batch_number",
    )
    await hass.async_block_till_done()
    assert hass.states.get(TOTAL).attributes["empty_bottles"] == 63

    await asyncio.sleep(0)
    await hass.async_block_till_done()
    data = next(v for k, v in hass_storage.items() if k.startswith(DOMAIN))["data"]
    assert data["totals"] == {"500": 140, "330": 0}


async def test_adjust_total(hass: HomeAssistant):
    await _setup(hass)
    await hass.services.async_call(
        DOMAIN, "adjust", {"entity_id": TOTAL, "amount": 24}, blocking=True
    )
    assert hass.states.get(TOTAL).state == "24"


async def test_each_beer_has_a_count_per_size(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass)
    small = _bottle_entity(hass, size="330")
    assert small == "number.pale_ale_330_ml_bottles"
    state = hass.states.get(small)
    assert state.state == "0"
    assert state.attributes["size"] == "330"
    assert state.attributes["main_size"] == "500"
    assert state.attributes["default_stock"] == 0
    assert hass.states.get(_bottle_entity(hass)).attributes["default_stock"] == 40

    await hass.services.async_call(
        "number", "set_value", {"entity_id": small, "value": 12}, blocking=True
    )
    await hass.services.async_call(
        DOMAIN, "adjust", {"entity_id": small, "amount": -1}, blocking=True
    )
    assert hass.states.get(small).state == "11"
    assert hass.states.get(_bottle_entity(hass)).state == "40"
    await hass.async_block_till_done()
    assert hass.states.get(TOTAL_330).attributes["full_bottles"] == 11
    assert hass.states.get(TOTAL).attributes["full_bottles"] == 40


async def test_main_size_330_starts_new_beers_small(hass: HomeAssistant):
    _set_source(hass, "serving")
    await _setup(hass, options={"main_size": "330"})
    assert hass.states.get(_bottle_entity(hass, size="330")).state == "40"
    assert hass.states.get(_bottle_entity(hass, size="500")).state == "0"


async def test_upgrade_from_one_count_per_beer(hass: HomeAssistant, hass_storage):
    hass_storage[DOMAIN] = {
        "version": 1,
        "key": DOMAIN,
        "data": {
            "beers": [{"key": "101", "name": "Pale Ale", "stock": 17}],
            "dismissed": [],
            "total_bottles": 120,
        },
    }
    entry = MockConfigEntry(domain=DOMAIN, data={CONF_DEFAULT_STOCK: 40})
    entry.add_to_hass(hass)
    registry = er.async_get(hass)
    old_beer = registry.async_get_or_create(
        "number",
        DOMAIN,
        "beer_101",
        config_entry=entry,
        suggested_object_id="pale_ale_bottles",
    )
    old_total = registry.async_get_or_create(
        "number",
        DOMAIN,
        "total_bottles",
        config_entry=entry,
        suggested_object_id="bottle_stock_total_bottles",
    )
    _set_source(hass, "serving")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()

    assert entry.minor_version == 2
    assert registry.async_get(old_beer.entity_id).unique_id == "beer_101_500"
    assert registry.async_get(old_total.entity_id).unique_id == "total_bottles_500"
    assert hass.states.get("number.pale_ale_bottles").state == "17"
    assert hass.states.get("number.bottle_stock_total_bottles").state == "120"
    assert hass.states.get(_bottle_entity(hass, size="330")).state == "0"
