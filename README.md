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
  bottles), it adds a beer with its own device and a count per bottle size:
  `number.<beer>_500_ml_bottles` and `number.<beer>_330_ml_bottles`. The main
  size (500 ml unless you change it) starts at 40 bottles and the other at 0.
  Change the main size and starting count under **Settings > Devices &
  services > Bottle Stock > Configure**.
- A beer bottled in both sizes just needs its other count set: hold its tile,
  switch to that size and set the count.
- Beers already conditioning or on serve when you install it are picked up
  straight away.
- When a beer moves on (for example to Completed), it comes off the card but
  keeps its count. If it comes back, the count carries on where it was.
- To stop tracking a beer, delete its device from the Bottle Stock integration
  page.

Counts are stored by the integration, so they survive restarts.

### Empties

`number.bottle_stock_total_500_ml_bottles` and
`number.bottle_stock_total_330_ml_bottles` hold how many bottles of each size
you own. Empties are the total minus the full bottles of that size on the
card (conditioning and serving beers). Each entity's `full_bottles` and
`empty_bottles` attributes keep these figures for automations. Totals start at
0 (not set).

Upgrading from 0.3 or earlier, each count becomes the main size's count and
keeps its entity ID (`number.<beer>_bottles`, `number.bottle_stock_total_bottles`).

## Card

```yaml
type: custom:bottle-stock-card
```

The integration loads the card for you, so you don't need to add a resource.

Each tile shows the beer name with its ABV in brackets, in the beer's bottle
cap color, and the bottles left with their size. A beer with bottles left in
both sizes shows both counts side by side. Set the cap color with the brew session's
**Cap color** select in the Grainfather integration; without one the name is
white. Conditioning beers have a dashed outline.

- **Tap** a tile to take a bottle. The tile flashes green. A tile at 0 flashes
  red and stays at 0.
  - If the beer has bottles left in both sizes, the tap brings up two large
    buttons, **500 ml** and **330 ml**: tap the one you took. Tap elsewhere to
    cancel; the picker also closes by itself after 5 seconds.
  - A beer with only one size left takes from it straight away.
- **Hold** a tile for the menu. Its **500 ml / 330 ml** switch picks the size
  the rest of the menu works on; it starts on the size you last took.
  - **Add one back**, for a mistap.
  - **− / +** and **Set to N**, to set the count. Hold − or + to step quickly.
  - **Full**, to reset the main size to the starting count.
- The last tile, **Empties**, shows empty bottles over the total for each
  size, such as `27/140 500 ml` and `8/24 330 ml`. It updates as you tap. A
  size you neither own nor have bottled is left off. **Tap** it to set the
  totals, with a size switch, − / + and ±10. A line turns red if the full
  bottles add up to more than the total. Until you set a total it shows `–`.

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
- `number.set_value` sets a count, or a total.

```yaml
action: bottle_stock.adjust
target:
  entity_id: number.pale_ale_500_ml_bottles
data:
  amount: -6
```

## Entity attributes

Each beer count entity has `size` (`500` or `330`), `main_size`, `beer_name`, `abv`, `cap_color`,
`cap_color_hex`, `batch_number`, `brew_session_id`, `status` (the last
Grainfather status), `active` (conditioning or serving), `serving`,
`source_entity_id` and `default_stock` (0 for the non-main size). The ABV comes from Grainfather's ABV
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
