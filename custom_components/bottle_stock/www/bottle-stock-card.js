// Bottle Stock card: one tile per beer on serve. Tap to take a bottle,
// hold for "add one back" and "set count". Built to fill a small screen.

const HOLD_MS = 550;
const MOVE_TOLERANCE_PX = 12;
const REPEAT_DELAY_MS = 400;
const REPEAT_EVERY_MS = 70;
const OPTIMISTIC_TTL_MS = 8000;
const GAP_PX = 6;
// Score layouts by the tile's shorter side, so 8 beers on a 3:2 card come
// out 4 x 2 rather than 3 + 3 + 2.
const TILE_ASPECT = 1;
const DEFAULT_ASPECT_RATIO = '3:2';

const DEFAULT_CONFIG = {
  low_stock: 6,
  show_empty: true,
  show_empties: true,
  sort: 'batch',
  columns: 0,
  aspect_ratio: DEFAULT_ASPECT_RATIO,
  height: '',
};

const SORTS = ['batch', 'name', 'stock'];

class BottleStockCard extends HTMLElement {
  constructor() {
    super();
    this._config = { ...DEFAULT_CONFIG };
    this._hass = null;
    this._tiles = new Map(); // entity_id -> tile element
    this._order = [];
    this._optimistic = new Map(); // entity_id -> { value, until }
    this._press = null;
    this._dialog = null; // { entityId, value, mode: 'beer' | 'total' }
    this._totalEntity = null; // number entity holding the bottles you own
    this._emptiesTile = null;
    this._empties = null; // { total, empty }
    this._repeat = null;
    this.attachShadow({ mode: 'open' });
    this._build();
  }

  static getStubConfig() {
    return { ...DEFAULT_CONFIG };
  }

  static getConfigForm() {
    return {
      schema: [
        { name: 'low_stock', selector: { number: { min: 0, max: 999, step: 1, mode: 'box' } } },
        { name: 'show_empty', selector: { boolean: {} } },
        { name: 'show_empties', selector: { boolean: {} } },
        {
          name: 'sort',
          selector: {
            select: {
              mode: 'dropdown',
              options: [
                { value: 'batch', label: 'Batch number' },
                { value: 'name', label: 'Name' },
                { value: 'stock', label: 'Bottles left (most first)' },
              ],
            },
          },
        },
        { name: 'columns', selector: { number: { min: 0, max: 12, step: 1, mode: 'box' } } },
        { name: 'aspect_ratio', selector: { text: {} } },
        { name: 'height', selector: { text: {} } },
      ],
      computeLabel: (schema) => ({
        low_stock: 'Low stock warning at',
        show_empty: 'Show beers with no bottles left',
        show_empties: 'Show the Empties tile',
        sort: 'Order',
        columns: 'Columns (0 = automatic)',
        aspect_ratio: 'Shape when not sized by the dashboard',
        height: 'Fixed height',
      })[schema.name],
      computeHelper: (schema) => ({
        low_stock: 'The count turns amber at or below this many bottles.',
        aspect_ratio: 'Only used where the dashboard does not size the card (masonry view, or rows set to auto).',
        height: 'Any CSS height, e.g. 100dvh. Overrides the dashboard size. Usually leave empty.',
      })[schema.name],
    };
  }

  setConfig(config) {
    const merged = { ...DEFAULT_CONFIG, ...(config || {}) };
    const low = Number(merged.low_stock);
    merged.low_stock = Number.isFinite(low) && low >= 0 ? Math.floor(low) : DEFAULT_CONFIG.low_stock;
    const cols = Number(merged.columns);
    merged.columns = Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : 0;
    merged.show_empty = merged.show_empty !== false;
    merged.show_empties = merged.show_empties !== false;
    merged.sort = SORTS.includes(merged.sort) ? merged.sort : 'batch';
    merged.height = typeof merged.height === 'string' ? merged.height.trim() : '';
    merged.aspect_ratio = _parseRatio(merged.aspect_ratio) ? String(merged.aspect_ratio) : DEFAULT_ASPECT_RATIO;
    this._config = merged;
    this._applySize();
    this._update(true);
  }

  set hass(hass) {
    this._hass = hass;
    this._update(false);
  }

  // Home Assistant sets this: "grid" in a sections view, "panel" in a panel view.
  set layout(value) {
    this._layoutMode = value;
    this._applySize();
  }

  get layout() {
    return this._layoutMode;
  }

  getCardSize() {
    return 4;
  }

  getGridOptions() {
    return { columns: 'full', rows: 4, min_columns: 3, min_rows: 2 };
  }

  // Fill the space Home Assistant gives the card. Only where it gives none
  // (masonry view, or rows set to auto) keep a display-like shape instead.
  _applySize() {
    const config = this._config;
    const style = this._card.style;
    const rows = config.grid_options && config.grid_options.rows;
    const sized = this._layoutMode === 'panel'
      || (this._layoutMode === 'grid' && rows !== 'auto');
    // The host must stretch too: HA puts it straight into a fixed-height cell.
    this.style.height = !config.height && sized ? '100%' : '';
    if (config.height) {
      style.height = config.height;
      style.aspectRatio = 'auto';
    } else if (sized) {
      style.height = '100%';
      style.aspectRatio = 'auto';
    } else {
      style.height = '';
      style.aspectRatio = String(_parseRatio(config.aspect_ratio));
    }
  }

  connectedCallback() {
    if (!this._resizeObserver) {
      this._resizeObserver = new ResizeObserver(() => this._layout());
    }
    this._resizeObserver.observe(this._grid);
  }

  disconnectedCallback() {
    if (this._resizeObserver) this._resizeObserver.disconnect();
    this._cancelPress();
    this._stopRepeat();
  }

  // ---- DOM ----------------------------------------------------------------

  _build() {
    this.shadowRoot.innerHTML = `
      <style>${STYLES}</style>
      <ha-card>
        <div class="grid" part="grid"></div>
        <div class="empty-state" hidden>No beers conditioning or on serve</div>
        <div class="backdrop" hidden>
          <div class="dialog" role="dialog" aria-modal="true">
            <div class="d-title"></div>
            <div class="stepper">
              <button type="button" class="step" data-step="-1" aria-label="One fewer">&minus;</button>
              <output class="d-value"></output>
              <button type="button" class="step" data-step="1" aria-label="One more">+</button>
            </div>
            <div class="actions">
              <button type="button" data-act="undo" class="beer-only">Add one back</button>
              <button type="button" data-act="down10" class="total-only">&minus;10</button>
              <button type="button" data-act="up10" class="total-only">+10</button>
              <button type="button" data-act="set" class="primary">Set to <span class="d-set"></span></button>
              <button type="button" data-act="full" class="beer-only">Full (<span class="d-full"></span>)</button>
              <button type="button" data-act="close">Cancel</button>
            </div>
          </div>
        </div>
      </ha-card>`;
    const root = this.shadowRoot;
    this._card = root.querySelector('ha-card');
    this._grid = root.querySelector('.grid');
    this._empty = root.querySelector('.empty-state');
    this._backdrop = root.querySelector('.backdrop');

    this._grid.addEventListener('pointerdown', (e) => this._onPointerDown(e));
    this._grid.addEventListener('pointermove', (e) => this._onPointerMove(e));
    this._grid.addEventListener('pointerup', (e) => this._onPointerUp(e));
    this._grid.addEventListener('pointercancel', () => this._cancelPress());
    this._grid.addEventListener('pointerleave', () => this._cancelPress());
    this._grid.addEventListener('contextmenu', (e) => this._onContextMenu(e));
    this._grid.addEventListener('click', (e) => this._onKeyboardClick(e));

    this._backdrop.addEventListener('click', (e) => {
      if (e.target === this._backdrop) this._closeDialog();
    });
    this._backdrop.addEventListener('contextmenu', (e) => e.preventDefault());
    this._backdrop.querySelector('.actions').addEventListener('click', (e) => this._onDialogAction(e));
    for (const btn of this._backdrop.querySelectorAll('.step')) {
      const step = Number(btn.dataset.step);
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this._stepDialog(step);
        this._startRepeat(step);
      });
      for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
        btn.addEventListener(type, () => this._stopRepeat());
      }
      btn.addEventListener('click', (e) => {
        if (e.detail === 0) this._stepDialog(step); // keyboard
      });
    }
  }

  _beers() {
    const states = (this._hass && this._hass.states) || {};
    const beers = [];
    for (const [entityId, stateObj] of Object.entries(states)) {
      if (!entityId.startsWith('number.')) continue;
      const attrs = stateObj.attributes || {};
      if (attrs.bottle_stock_entity_type !== 'beer') continue;
      // "active": conditioning or serving. Older versions only had "serving".
      const active = attrs.active !== undefined ? attrs.active === true : attrs.serving === true;
      if (!active) continue;
      const stock = Number.parseInt(stateObj.state, 10);
      if (!Number.isFinite(stock)) continue;
      const count = this._displayCount(entityId, stock);
      if (!this._config.show_empty && count <= 0 && !this._tiles.has(entityId)) continue;
      beers.push({
        entityId,
        count,
        name: attrs.beer_name || attrs.friendly_name || entityId,
        abv: Number.parseFloat(attrs.abv),
        capColor: attrs.cap_color_hex || '',
        conditioning: attrs.status === 'conditioning',
        batch: Number.parseInt(attrs.batch_number, 10),
        defaultStock: Number.parseInt(attrs.default_stock, 10) || 40,
      });
    }
    const byName = (a, b) => String(a.name).localeCompare(String(b.name));
    const sorters = {
      batch: (a, b) => {
        const an = Number.isFinite(a.batch) ? a.batch : Infinity;
        const bn = Number.isFinite(b.batch) ? b.batch : Infinity;
        return an - bn || byName(a, b);
      },
      name: byName,
      stock: (a, b) => b.count - a.count || byName(a, b),
    };
    beers.sort(sorters[this._config.sort]);
    return beers;
  }

  _displayCount(entityId, stock) {
    const pending = this._optimistic.get(entityId);
    if (!pending) return stock;
    if (Date.now() > pending.until || stock === pending.value) {
      this._optimistic.delete(entityId);
      return stock;
    }
    return pending.value;
  }

  _update(force) {
    if (!this._hass) return;
    // With show_empty off, a beer that just hit 0 keeps its tile until the
    // set of beers next changes, so the tap that emptied it still flashes.
    let beers = this._beers();
    // Keep the tile order stable while tapping ("stock" order would shuffle
    // tiles under a finger); re-order only when the set of beers changes.
    const ids = beers.map((b) => b.entityId);
    const sameSet = ids.length === this._order.length && ids.every((id) => this._tiles.has(id));
    if (force || !sameSet) {
      const keep = this._config.show_empty ? beers : beers.filter((b) => b.count > 0);
      this._rebuildTiles(keep);
      beers = keep;
    }
    const byId = new Map(beers.map((b) => [b.entityId, b]));
    for (const [entityId, tile] of this._tiles) {
      const beer = byId.get(entityId);
      if (beer) this._paintTile(tile, beer);
    }
    this._updateEmpties(beers);
    this._empty.hidden = this._tiles.size > 0 || Boolean(this._emptiesTile);
    if (this._dialog) this._paintDialog();
  }

  // Empties = every bottle you own minus the full ones on the card. Uses the
  // counts as shown, so it moves the moment a tile is tapped.
  _updateEmpties(beers) {
    const states = this._hass.states || {};
    const totalId = Object.keys(states).find((id) => id.startsWith('number.')
      && (states[id].attributes || {}).bottle_stock_entity_type === 'total');
    this._totalEntity = totalId || null;
    const want = Boolean(this._config.show_empties && totalId);
    if (want !== Boolean(this._emptiesTile)) {
      this._emptiesTile = want ? this._makeEmptiesTile() : null;
      this._layout();
    }
    if (!want) {
      this._empties = null;
      return;
    }
    const total = this._displayCount(totalId, Number.parseInt(states[totalId].state, 10) || 0);
    const full = beers.reduce((sum, beer) => sum + Math.max(0, beer.count), 0);
    this._empties = { total, empty: total - full };
    const count = this._emptiesTile.lastChild;
    const text = total > 0 ? `${total - full}/${total}` : '–';
    if (count.textContent !== text) count.textContent = text;
    this._emptiesTile.classList.toggle('short', total > 0 && total - full < 0);
    this._emptiesTile.setAttribute('aria-label', total > 0
      ? `Empties: ${total - full} of ${total} bottles. Tap to set the total.`
      : 'Empties. Tap to set how many bottles you own.');
  }

  _makeEmptiesTile() {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'tile empties';
    tile.dataset.entity = EMPTIES_KEY;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = 'Empties';
    const count = document.createElement('span');
    count.className = 'count';
    tile.append(name, count);
    return tile;
  }

  _rebuildTiles(beers) {
    const next = new Map();
    for (const beer of beers) {
      let tile = this._tiles.get(beer.entityId);
      if (!tile) {
        tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'tile';
        tile.dataset.entity = beer.entityId;
        const name = document.createElement('span');
        name.className = 'name';
        const beerName = document.createElement('span');
        beerName.className = 'beer';
        const abv = document.createElement('span');
        abv.className = 'abv';
        name.append(beerName, abv);
        const count = document.createElement('span');
        count.className = 'count';
        tile.append(name, count);
        tile.addEventListener('animationend', () => tile.classList.remove('flash', 'flash-bad'));
      }
      next.set(beer.entityId, tile);
    }
    this._tiles = next;
    this._order = beers.map((b) => b.entityId);
    this._layout();
  }

  _paintTile(tile, beer) {
    const name = tile.firstChild;
    const count = tile.lastChild;
    const [beerName, abv] = name.children;
    const abvText = Number.isFinite(beer.abv) ? `(${beer.abv.toFixed(1)}%)` : '';
    const label = abvText ? `${beer.name} ${abvText}` : beer.name;
    if (beerName.textContent !== beer.name) beerName.textContent = beer.name;
    if (abv.textContent !== abvText) abv.textContent = abvText;
    abv.hidden = !abvText;
    const nameStyle = _capColorStyle(beer.capColor);
    if (name.getAttribute('style') !== nameStyle) name.setAttribute('style', nameStyle);
    tile.classList.toggle('conditioning', beer.conditioning);
    const text = String(beer.count);
    if (count.textContent !== text) count.textContent = text;
    tile.classList.toggle('low', beer.count > 0 && beer.count <= this._config.low_stock);
    tile.classList.toggle('out', beer.count <= 0);
    tile.setAttribute('aria-label', `${label}: ${beer.count} bottles${beer.conditioning ? ', conditioning' : ''}. Tap to take one, hold for more.`);
    tile._beer = beer;
  }

  // Pick the column count that gives the biggest tiles, then lay tiles out in
  // rows so a short last row stretches to fill the width.
  _layout() {
    const order = this._emptiesTile ? [...this._order, EMPTIES_KEY] : this._order;
    const tileFor = (id) => (id === EMPTIES_KEY ? this._emptiesTile : this._tiles.get(id));
    const n = order.length;
    const grid = this._grid;
    if (!n) {
      grid.replaceChildren();
      return;
    }
    const width = grid.clientWidth || 320;
    const height = grid.clientHeight || 240;
    let columns = this._config.columns;
    if (!columns) {
      let best = -1;
      for (let c = 1; c <= n; c += 1) {
        const r = Math.ceil(n / c);
        const w = (width - GAP_PX * (c - 1)) / c;
        const h = (height - GAP_PX * (r - 1)) / r;
        const score = Math.min(w, h * TILE_ASPECT);
        if (score > best + 0.5) {
          best = score;
          columns = c;
        }
      }
    }
    const rows = [];
    const rowCount = Math.ceil(n / columns);
    // Spread tiles evenly: 5 tiles in 2 rows is 3 + 2, not 4 + 1.
    const base = Math.floor(n / rowCount);
    let extra = n % rowCount;
    let index = 0;
    for (let r = 0; r < rowCount; r += 1) {
      const size = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      const row = document.createElement('div');
      row.className = 'row';
      for (const id of order.slice(index, index + size)) row.append(tileFor(id));
      index += size;
      rows.push(row);
    }
    grid.replaceChildren(...rows);
  }

  // ---- Tap and hold -------------------------------------------------------

  _tileFrom(event) {
    const tile = event.target.closest && event.target.closest('.tile');
    return tile && this._grid.contains(tile) ? tile : null;
  }

  _onPointerDown(event) {
    if (event.button !== undefined && event.button !== 0) return;
    const tile = this._tileFrom(event);
    if (!tile) return;
    this._cancelPress();
    tile.classList.add('pressing');
    this._press = {
      tile,
      x: event.clientX,
      y: event.clientY,
      held: false,
      timer: setTimeout(() => {
        if (!this._press) return;
        this._press.held = true;
        tile.classList.remove('pressing');
        this._haptic('medium');
        this._openDialog(tile.dataset.entity);
      }, HOLD_MS),
    };
  }

  _onPointerMove(event) {
    if (!this._press || this._press.held) return;
    const dx = event.clientX - this._press.x;
    const dy = event.clientY - this._press.y;
    if (Math.hypot(dx, dy) > MOVE_TOLERANCE_PX) this._cancelPress();
  }

  _onPointerUp(event) {
    const press = this._press;
    if (!press) return;
    this._cancelPress();
    if (press.held) return;
    if (this._tileFrom(event) !== press.tile) return;
    this._take(press.tile.dataset.entity);
  }

  _onContextMenu(event) {
    // Right click, the menu key, or a browser's own long-press: open the menu.
    event.preventDefault();
    const tile = this._tileFrom(event);
    if (!tile) return;
    if (this._press) this._press.held = true;
    this._openDialog(tile.dataset.entity);
  }

  _onKeyboardClick(event) {
    if (event.detail !== 0) return; // pointer clicks are handled above
    const tile = this._tileFrom(event);
    if (tile) this._take(tile.dataset.entity);
  }

  _cancelPress() {
    if (!this._press) return;
    clearTimeout(this._press.timer);
    this._press.tile.classList.remove('pressing');
    this._press = null;
  }

  _take(entityId) {
    if (entityId === EMPTIES_KEY) {
      this._openDialog(EMPTIES_KEY);
      return;
    }
    const tile = this._tiles.get(entityId);
    if (!tile || !tile._beer) return;
    const current = tile._beer.count;
    if (current <= 0) {
      this._flash(tile, false);
      this._haptic('failure');
      return;
    }
    this._setOptimistic(entityId, current - 1);
    this._flash(tile, true);
    this._haptic('light');
    this._adjust(entityId, -1);
  }

  _setOptimistic(entityId, value) {
    this._optimistic.set(entityId, { value, until: Date.now() + OPTIMISTIC_TTL_MS });
    const tile = this._tiles.get(entityId);
    if (tile && tile._beer) this._paintTile(tile, { ...tile._beer, count: value });
    // A beer's count or the total changed: the Empties tile follows at once.
    if (this._hass) this._updateEmpties(this._beers());
  }

  async _adjust(entityId, amount) {
    try {
      await this._hass.callService('bottle_stock', 'adjust', { amount }, { entity_id: entityId });
    } catch (error) {
      this._failed(entityId, error);
    }
  }

  async _setValue(entityId, value) {
    try {
      await this._hass.callService('number', 'set_value', { value }, { entity_id: entityId });
    } catch (error) {
      this._failed(entityId, error);
    }
  }

  _failed(entityId, error) {
    console.error('Bottle Stock card: update failed', error);
    this._optimistic.delete(entityId);
    const tile = this._tiles.get(entityId);
    if (tile) this._flash(tile, false);
    this._update(false);
  }

  _flash(tile, ok) {
    tile.classList.remove('flash', 'flash-bad');
    void tile.offsetWidth; // restart the animation on repeated taps
    tile.classList.add(ok ? 'flash' : 'flash-bad');
  }

  _haptic(type) {
    window.dispatchEvent(new CustomEvent('haptic', { detail: type, bubbles: true, composed: true }));
  }

  // ---- Hold menu ----------------------------------------------------------

  _openDialog(entityId) {
    if (this._dialog && this._dialog.entityId === entityId) return;
    if (entityId === EMPTIES_KEY) {
      if (!this._totalEntity || !this._empties) return;
      // Not set yet: start from the full bottles, the least it can be.
      const { total, empty } = this._empties;
      this._dialog = { entityId, mode: 'total', value: total > 0 ? total : total - empty };
    } else {
      const tile = this._tiles.get(entityId);
      if (!tile || !tile._beer) return;
      this._dialog = { entityId, mode: 'beer', value: tile._beer.count };
    }
    this._backdrop.hidden = false;
    this._paintDialog();
  }

  _closeDialog() {
    this._stopRepeat();
    this._dialog = null;
    this._backdrop.hidden = true;
  }

  _paintDialog() {
    const root = this._backdrop;
    const totalMode = this._dialog.mode === 'total';
    root.querySelector('.dialog').classList.toggle('total-mode', totalMode);
    if (totalMode) {
      if (!this._totalEntity) {
        this._closeDialog();
        return;
      }
      root.querySelector('.d-title').textContent = 'Total bottles';
      root.querySelector('.d-value').textContent = String(this._dialog.value);
      root.querySelector('.d-set').textContent = String(this._dialog.value);
      return;
    }
    const tile = this._tiles.get(this._dialog.entityId);
    if (!tile || !tile._beer) {
      this._closeDialog();
      return;
    }
    const beer = tile._beer;
    root.querySelector('.d-title').textContent = beer.name;
    root.querySelector('.d-value').textContent = String(this._dialog.value);
    root.querySelector('.d-set').textContent = String(this._dialog.value);
    root.querySelector('.d-full').textContent = String(beer.defaultStock);
  }

  _stepDialog(step) {
    if (!this._dialog) return;
    this._dialog.value = Math.max(0, Math.min(9999, this._dialog.value + step));
    this._paintDialog();
  }

  _startRepeat(step) {
    this._stopRepeat();
    this._repeat = setTimeout(() => {
      this._repeat = setInterval(() => this._stepDialog(step), REPEAT_EVERY_MS);
    }, REPEAT_DELAY_MS);
  }

  _stopRepeat() {
    if (this._repeat) {
      clearTimeout(this._repeat);
      clearInterval(this._repeat);
      this._repeat = null;
    }
  }

  _onTotalAction(act) {
    if (act === 'down10' || act === 'up10') {
      this._stepDialog(act === 'up10' ? 10 : -10);
      return;
    }
    const entityId = this._totalEntity;
    const value = this._dialog.value;
    this._closeDialog();
    if (act !== 'set' || !entityId) return;
    this._setOptimistic(entityId, value);
    this._setValue(entityId, value);
    if (this._emptiesTile) this._flash(this._emptiesTile, true);
  }

  _onDialogAction(event) {
    const button = event.target.closest('button[data-act]');
    if (!button || !this._dialog) return;
    if (this._dialog.mode === 'total') {
      this._onTotalAction(button.dataset.act);
      return;
    }
    const { entityId } = this._dialog;
    const tile = this._tiles.get(entityId);
    const beer = tile && tile._beer;
    const act = button.dataset.act;
    const chosen = this._dialog.value;
    this._closeDialog();
    if (!beer || act === 'close') return;
    if (act === 'undo') {
      this._setOptimistic(entityId, beer.count + 1);
      this._flash(tile, true);
      this._adjust(entityId, 1);
    } else if (act === 'set' || act === 'full') {
      const value = act === 'full' ? beer.defaultStock : chosen;
      this._setOptimistic(entityId, value);
      this._flash(tile, true);
      this._setValue(entityId, value);
    }
  }
}

const DEFAULT_NAME_COLOR = '#ffffff';

// The name takes the bottle cap color set in Grainfather (white when none is
// set). Very dark caps (black, brown) get a light glow so they stay readable.
function _capColorStyle(hex) {
  const color = /^#[0-9a-f]{6}$/i.test(hex || '') ? hex : DEFAULT_NAME_COLOR;
  const r = parseInt(color.slice(1, 3), 16) / 255;
  const g = parseInt(color.slice(3, 5), 16) / 255;
  const b = parseInt(color.slice(5, 7), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const glow = luminance < 0.25 ? ' text-shadow: 0 0 3px rgba(255, 255, 255, 0.85);' : '';
  return `color: ${color};${glow}`;
}

// "3:2", "3/2" or "1.5" -> 1.5; null when unusable.
function _parseRatio(value) {
  const text = String(value ?? '').trim();
  const parts = text.split(/[:/x]/i).map((part) => Number(part.trim()));
  const ratio = parts.length === 2 ? parts[0] / parts[1] : parts.length === 1 ? parts[0] : NaN;
  return Number.isFinite(ratio) && ratio > 0.2 && ratio < 10 ? ratio : null;
}

const EMPTIES_KEY = '__empties__';

const STYLES = `
  :host { display: block; }
  ha-card {
    display: block;
    position: relative;
    box-sizing: border-box;
    min-height: 120px;
    padding: ${GAP_PX}px;
    overflow: hidden;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  .grid {
    height: 100%;
    display: flex;
    flex-direction: column;
    gap: ${GAP_PX}px;
  }
  .row {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    gap: ${GAP_PX}px;
  }
  .tile {
    flex: 1 1 0;
    min-width: 0;
    container-type: size;
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-evenly;
    gap: 2px;
    padding: 4px 6px;
    border: none;
    border-radius: 12px;
    font: inherit;
    color: var(--primary-text-color);
    background: var(--bottle-stock-tile-color, rgba(var(--rgb-primary-color, 3, 169, 244), 0.14));
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
    transition: transform 120ms ease, background-color 200ms ease;
  }
  .tile.empties .name { font-style: italic; }
  .tile.empties .count { font-style: italic; font-size: clamp(16px, min(40cqh, 24cqw), 200px); }
  .tile.empties.short .count { color: var(--error-color, #db4437); }
  .dialog .total-only { display: none; }
  .dialog.total-mode .total-only { display: block; }
  .dialog.total-mode .beer-only { display: none; }
  .tile.conditioning { outline: 2px dashed rgba(255, 255, 255, 0.35); outline-offset: -4px; }
  .tile:focus-visible { outline: 3px solid var(--primary-color); outline-offset: -3px; }
  .tile.pressing { transform: scale(0.96); }
  .name {
    max-width: 100%;
    font-size: clamp(11px, 13cqmin, 64px);
    font-weight: 500;
    line-height: 1.1;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  /* A long name is cut at two lines; the ABV below it always shows. */
  .beer {
    max-width: 100%;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow-wrap: anywhere;
  }
  .abv { white-space: nowrap; }
  .count {
    font-size: clamp(20px, min(48cqh, 40cqw), 260px);
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  .tile.low .count { color: var(--warning-color, #ffa600); }
  .tile.out { opacity: 0.45; }
  .tile.out .count { color: var(--error-color, #db4437); }
  .tile.flash { animation: flash-ok 450ms ease-out; }
  .tile.flash .count { animation: pop 450ms ease-out; }
  .tile.flash-bad { animation: flash-bad 450ms ease-out; }
  @keyframes flash-ok {
    0% { background: var(--success-color, #43a047); }
    100% { background: var(--bottle-stock-tile-color, rgba(var(--rgb-primary-color, 3, 169, 244), 0.14)); }
  }
  @keyframes flash-bad {
    0%, 40% { background: var(--error-color, #db4437); }
    100% { background: var(--bottle-stock-tile-color, rgba(var(--rgb-primary-color, 3, 169, 244), 0.14)); }
  }
  @keyframes pop {
    0% { transform: scale(1.25); }
    100% { transform: scale(1); }
  }
  .empty-state {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--secondary-text-color);
    font-size: 1.2rem;
  }
  .backdrop {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 4%;
    background: rgba(0, 0, 0, 0.6);
    container-type: size;
  }
  [hidden] { display: none !important; }
  .dialog {
    box-sizing: border-box;
    width: min(100%, 520px);
    max-height: 100%;
    display: flex;
    flex-direction: column;
    gap: 3cqmin;
    padding: 4cqmin;
    border-radius: 16px;
    background: var(--card-background-color, #1c1c1c);
    color: var(--primary-text-color);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
  }
  .d-title {
    font-size: clamp(14px, 7cqmin, 28px);
    font-weight: 600;
    text-align: center;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stepper {
    display: grid;
    grid-template-columns: 1fr 1.3fr 1fr;
    align-items: center;
    gap: 3cqmin;
  }
  .d-value {
    text-align: center;
    font-size: clamp(28px, 18cqmin, 96px);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 3cqmin;
  }
  .dialog button {
    min-height: 44px;
    border: none;
    border-radius: 12px;
    font: inherit;
    font-size: clamp(13px, 5.5cqmin, 22px);
    font-weight: 500;
    color: var(--primary-text-color);
    background: var(--secondary-background-color, rgba(127, 127, 127, 0.2));
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  .dialog button:active { filter: brightness(1.3); }
  .dialog .step {
    min-height: clamp(48px, 18cqmin, 96px);
    font-size: clamp(28px, 14cqmin, 64px);
    line-height: 1;
  }
  .dialog .primary {
    background: var(--primary-color);
    color: var(--text-primary-color, #fff);
  }
`;

if (!customElements.get('bottle-stock-card')) {
  customElements.define('bottle-stock-card', BottleStockCard);
}

window.customCards = window.customCards || [];
if (!window.customCards.some((card) => card.type === 'bottle-stock-card')) {
  window.customCards.push({
    type: 'bottle-stock-card',
    name: 'Bottle Stock',
    description: 'Tap a beer to take a bottle; hold to add one back or set the count.',
    preview: false,
  });
}
