from unittest.mock import AsyncMock

import pytest

import custom_components.bottle_stock as bottle_stock


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations):
    yield


@pytest.fixture(autouse=True)
def no_frontend(monkeypatch):
    """Skip serving the card; the frontend and http stack are not loaded in tests."""
    monkeypatch.setattr(bottle_stock, "_async_register_card", AsyncMock())


@pytest.fixture(autouse=True)
async def no_manifest_dependencies(hass):
    from homeassistant import loader

    integration = await loader.async_get_integration(hass, "bottle_stock")
    integration.manifest["dependencies"] = []
    integration.__dict__.pop("dependencies", None)
    integration._all_dependencies = set()
