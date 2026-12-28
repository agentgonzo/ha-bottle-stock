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

from .const import (
    CONF_DEFAULT_STOCK,
    CONF_MAIN_SIZE,
    DEFAULT_MAIN_SIZE,
    DEFAULT_STOCK,
    DOMAIN,
    MAX_STOCK,
    SIZES,
)


def _schema(default: int, main_size: str) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_DEFAULT_STOCK, default=default): selector.NumberSelector(
                selector.NumberSelectorConfig(
                    min=1, max=MAX_STOCK, step=1, mode=selector.NumberSelectorMode.BOX
                )
            ),
            vol.Required(CONF_MAIN_SIZE, default=main_size): selector.SelectSelector(
                selector.SelectSelectorConfig(
                    options=[
                        selector.SelectOptionDict(value=size, label=f"{size} ml")
                        for size in SIZES
                    ],
                    mode=selector.SelectSelectorMode.LIST,
                )
            ),
        }
    )


def _clean(user_input: dict[str, Any]) -> dict[str, Any]:
    return {
        CONF_DEFAULT_STOCK: int(user_input[CONF_DEFAULT_STOCK]),
        CONF_MAIN_SIZE: str(user_input.get(CONF_MAIN_SIZE, DEFAULT_MAIN_SIZE)),
    }


class BottleStockConfigFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1
    # 1.2: one bottle count per size (unique IDs gained a size suffix).
    MINOR_VERSION = 2

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(
                title="Bottle Stock", data=_clean(user_input)
            )
        return self.async_show_form(
            step_id="user", data_schema=_schema(DEFAULT_STOCK, DEFAULT_MAIN_SIZE)
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return BottleStockOptionsFlow()


class BottleStockOptionsFlow(OptionsFlow):
    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            return self.async_create_entry(data=_clean(user_input))
        entry = self.config_entry
        stock = entry.options.get(
            CONF_DEFAULT_STOCK, entry.data.get(CONF_DEFAULT_STOCK, DEFAULT_STOCK)
        )
        main_size = entry.options.get(
            CONF_MAIN_SIZE, entry.data.get(CONF_MAIN_SIZE, DEFAULT_MAIN_SIZE)
        )
        return self.async_show_form(
            step_id="init", data_schema=_schema(int(stock), str(main_size))
        )
