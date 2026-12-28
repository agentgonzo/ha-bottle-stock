# Bottle Stock

A Home Assistant integration and card that count the bottles left of each
beer you have on serve. It works alongside the
[Grainfather integration](https://github.com/fidley/grainfather_integration)
and doesn't change it.

![Bottle Stock card on a 480×320 screen](docs/card.jpg)

## How it works

- The integration watches Grainfather's **Batch Number** sensors (the ones with
  `grainfather_entity_type: brew_session`).
- When a brew session moves to **Conditioning** or **Serving** (the beer is in
  bottles), it adds a beer with its own device and a `number.<beer>_bottles`
  entity, starting at 40 bottles. You can change
  the starting count under **Settings > Devices & services > Bottle Stock >
  Configure**.
- Beers already conditioning or on serve when you install it are picked up
  straight away.
- When a beer moves on (for example to Completed), it comes off the card but
  keeps its count. If it comes back, the count carries on where it was.
- To stop tracking a beer, delete its device from the Bottle Stock integration
  page.

Counts are stored by the integration, so they survive restarts.

### Empties

`number.bottle_stock_total_bottles` holds how many bottles you own. Empties
are the total minus the full bottles of the beers on the card (conditioning
and serving). The entity's `full_bottles` and `empty_bottles` attributes keep
these figures for automations. The total starts at 0 (not set).

## Card

```yaml
type: custom:bottle-stock-card
```

The integration loads the card for you, so you don't need to add a resource.

Each tile shows the beer name with its ABV in brackets, in the beer's bottle
cap color, and the bottles left. Set the cap color with the brew session's
**Cap color** select in the Grainfather integration; without one the name is
white. Conditioning beers have a dashed outline.

- **Tap** a tile to take a bottle. The tile flashes green. A tile at 0 flashes
  red and stays at 0.
- **Hold** a tile for the menu:
  - **Add one back**, for a mistap.
  - **− / +** and **Set to N**, to set the count. Hold − or + to step quickly.
  - **Full**, to reset to the starting count.
- The last tile, **Empties**, shows empty bottles over the total, such as
  `27/140`. It updates as you tap. **Tap** it to set the total number of
  bottles you own, with − / + and ±10. It turns red if the full bottles add up
  to more than the total. Until you set a total it shows `–`.

The grid picks the column count that gives the biggest tiles for the screen,
and a short last row stretches to fill the width.

| Option | Default | Meaning |
| --- | --- | --- |
| `low_stock` | `6` | The count turns amber at or below this. |
| `show_empty` | `true` | Show beers with 0 bottles left (dimmed). |
| `show_empties` | `true` | Show the Empties tile last. |
| `sort` | `batch` | `batch`, `name` or `stock` (most first). |
| `columns` | `0` | Fixed column count; `0` picks automatically. |
| `aspect_ratio` | `3:2` | Shape used only where the dashboard doesn't size the card (masonry view, or rows set to auto). |
| `height` | none | Any CSS height, such as `100dvh`. Overrides the dashboard's size. |

### Size

The card uses Home Assistant's normal card sizing. In a sections view it
fills its grid cell, which starts full width and 4 rows tall; resize it in
the dashboard editor like any other card. In a panel view it fills the panel.
The tiles lay out to fit, so 8 beers in a wide, short cell come out 4 × 2.

Only a masonry view (or rows set to *auto*) leaves the height to the card.
There it keeps the `aspect_ratio` shape, 3:2 by default.

For a kiosk screen, put the card alone in a **Panel** view.

## Actions

- `bottle_stock.adjust` adds or removes bottles: `amount: -1` takes one. The
  count never goes below 0.
- `number.set_value` sets the count, or the total on
  `number.bottle_stock_total_bottles`.

```yaml
action: bottle_stock.adjust
target:
  entity_id: number.pale_ale_bottles
data:
  amount: -6
```

## Entity attributes

Each `number.*_bottles` entity has `beer_name`, `abv`, `cap_color`,
`cap_color_hex`, `batch_number`, `brew_session_id`, `status` (the last
Grainfather status), `active` (conditioning or serving), `serving`,
`source_entity_id` and `default_stock`. The ABV comes from Grainfather's ABV
sensor and the cap color from its Batch Number sensor.

## Installation

### HACS

Add this repository as a custom repository of type **Integration**, install
**Bottle Stock**, restart Home Assistant, then add the integration from
**Settings > Devices & services**.

### Manual

Copy `custom_components/bottle_stock` into your Home Assistant
`custom_components` folder, restart, then add the integration.

## Development

```bash
python3.13 -m venv .venv
.venv/bin/pip install "pytest-homeassistant-custom-component==0.13.316" ruff
.venv/bin/ruff check .
.venv/bin/pytest
```
