"""Constants for Bottle Stock."""

from __future__ import annotations

DOMAIN = "bottle_stock"
PLATFORMS = ["number"]

CONF_DEFAULT_STOCK = "default_stock"
DEFAULT_STOCK = 40
CONF_MAIN_SIZE = "main_size"
# Bottle sizes in ml, as strings (they key storage, unique IDs and attributes).
SIZES = ("500", "330")
DEFAULT_MAIN_SIZE = "500"
MAX_STOCK = 9999

# Attribute values the Grainfather integration puts on its Batch Number sensor.
SOURCE_ENTITY_TYPE_ATTR = "grainfather_entity_type"
SOURCE_ENTITY_TYPE = "brew_session"
SERVING_STATUS = "serving"
CONDITIONING_STATUS = "conditioning"
# Bottled beers: tracked (and shown on the card) in these statuses.
TRACKED_STATUSES = frozenset({CONDITIONING_STATUS, SERVING_STATUS})

# Marks our number entities so the card can find them.
ENTITY_TYPE_ATTR = "bottle_stock_entity_type"
ENTITY_TYPE = "beer"
ENTITY_TYPE_TOTAL = "total"

SERVICE_ADJUST = "adjust"
ATTR_AMOUNT = "amount"

SIGNAL_BEER_ADDED = f"{DOMAIN}_beer_added"
SIGNAL_BEER_UPDATED = f"{DOMAIN}_beer_updated_{{}}"
SIGNAL_TOTAL_UPDATED = f"{DOMAIN}_total_updated"

STORAGE_KEY = DOMAIN
STORAGE_VERSION = 1

CARD_FILENAME = "bottle-stock-card.js"
CARD_URL_BASE = f"/{DOMAIN}"
