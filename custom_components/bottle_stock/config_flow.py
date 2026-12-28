"""Config flow for Bottle Stock."""

from __future__ import annotations

from typing import Any

import voluptuous as vol
from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import callback
from homeassistant.helpers import selector

from .const import CONF_DEFAULT_STOCK, DEFAULT_STOCK, DOMAIN, MAX_STOCK


def _schema(default: int) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_DEFAULT_STOCK, default=default): selector.NumberSelector(
                selector.NumberSelectorConfig(
                    min=1, max=MAX_STOCK, step=1, mode=selector.NumberSelectorMode.BOX
                )
            ),
        }
    )


class BottleStockConfigFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(
                title="Bottle Stock",
                data={CONF_DEFAULT_STOCK: int(user_input[CONF_DEFAULT_STOCK])},
            )
        return self.async_show_form(step_id="user", data_schema=_schema(DEFAULT_STOCK))

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return BottleStockOptionsFlow()


class BottleStockOptionsFlow(OptionsFlow):
    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(
                data={CONF_DEFAULT_STOCK: int(user_input[CONF_DEFAULT_STOCK])}
            )
        current = self.config_entry.options.get(
            CONF_DEFAULT_STOCK,
            self.config_entry.data.get(CONF_DEFAULT_STOCK, DEFAULT_STOCK),
        )
        return self.async_show_form(step_id="init", data_schema=_schema(int(current)))
