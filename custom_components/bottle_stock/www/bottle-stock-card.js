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
    this._tiles = new Map(); // beer key (brew session ID) -> tile element
    this._order = [];
    this._optimistic = new Map(); // entity_id -> { value, until }
    this._press = null;
    this._dialog = null; // { key, size, value, mode: 'beer' | 'total' }
    this._picker = null; // { key, opened, timer }
    this._lastSize = new Map(); // beer key -> size last taken
    this._emptiesTile = null;
    this._empties = null; // [{ size, entityId, total, full, empty }]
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
    this._closePicker();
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
            <div class="sizes" role="group" aria-label="Bottle size">
              <button type="button" data-size="500">500 ml</button>
              <button type="button" data-size="330">330 ml</button>
            </div>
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
        <div class="picker" role="dialog" aria-modal="true" aria-label="Which size?" hidden>
          <div class="p-title"></div>
          <div class="p-sizes">
            <button type="button" data-size="500"><span class="p-size">500 ml</span><span class="p-left"></span></button>
            <button type="button" data-size="330"><span class="p-size">330 ml</span><span class="p-left"></span></button>
          </div>
        </div>
      </ha-card>`;
    const root = this.shadowRoot;
    this._card = root.querySelector('ha-card');
    this._grid = root.querySelector('.grid');
    this._empty = root.querySelector('.empty-state');
    this._backdrop = root.querySelector('.backdrop');
    this._pickerEl = root.querySelector('.picker');
    this._pickerEl.addEventListener('click', (e) => this._onPickerClick(e));
    this._pickerEl.addEventListener('contextmenu', (e) => e.preventDefault());
    this._backdrop.querySelector('.sizes').addEventListener('click', (e) => {
      const button = e.target.closest('button[data-size]');
      if (button) this._switchSize(button.dataset.size);
    });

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
    const byKey = new Map();
    for (const [entityId, stateObj] of Object.entries(states)) {
      if (!entityId.startsWith('number.')) continue;
      const attrs = stateObj.attributes || {};
      if (attrs.bottle_stock_entity_type !== 'beer') continue;
      // "active": conditioning or serving. Older versions only had "serving".
      const active = attrs.active !== undefined ? attrs.active === true : attrs.serving === true;
      if (!active) continue;
      const stock = Number.parseInt(stateObj.state, 10);
      if (!Number.isFinite(stock)) continue;
      // One entity per beer and size. Before 0.4 there was one, with no size.
      const size = _size(attrs.size);
      const key = String(attrs.brew_session_id ?? entityId);
      let beer = byKey.get(key);
      if (!beer) {
        beer = {
          key,
          name: attrs.beer_name || attrs.friendly_name || entityId,
          abv: Number.parseFloat(attrs.abv),
          capColor: attrs.cap_color_hex || '',
          conditioning: attrs.status === 'conditioning',
          batch: Number.parseInt(attrs.batch_number, 10),
          mainSize: _size(attrs.main_size),
          sizes: {},
        };
        byKey.set(key, beer);
      }
      beer.sizes[size] = {
        entityId,
        count: this._displayCount(entityId, stock),
        defaultStock: Number.parseInt(attrs.default_stock, 10) || 0,
      };
    }
    const beers = [];
    for (const beer of byKey.values()) {
      beer.count = Object.values(beer.sizes).reduce((sum, part) => sum + Math.max(0, part.count), 0);
      // Sizes with bottles left. Two of them means a tap asks which one.
      beer.inUse = SIZES.filter((size) => beer.sizes[size] && beer.sizes[size].count > 0);
      if (!this._config.show_empty && beer.count <= 0 && !this._tiles.has(beer.key)) continue;
      beers.push(beer);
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

  // The sizes a tile shows: those with bottles left, else the main size at 0.
  _shownSizes(beer) {
    if (beer.inUse.length) return beer.inUse;
    if (beer.sizes[beer.mainSize]) return [beer.mainSize];
    return Object.keys(beer.sizes).slice(0, 1);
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
    const keys = beers.map((b) => b.key);
    const sameSet = keys.length === this._order.length && keys.every((key) => this._tiles.has(key));
    if (force || !sameSet) {
      const keep = this._config.show_empty ? beers : beers.filter((b) => b.count > 0);
      this._rebuildTiles(keep);
      beers = keep;
    }
    const byKey = new Map(beers.map((b) => [b.key, b]));
    for (const [key, tile] of this._tiles) {
      const beer = byKey.get(key);
      if (beer) this._paintTile(tile, beer);
    }
    this._updateEmpties(beers);
    this._empty.hidden = this._tiles.size > 0 || Boolean(this._emptiesTile);
    if (this._dialog) this._paintDialog();
    if (this._picker) this._paintPicker();
  }

  // Empties = the bottles of a size you own minus the full ones on the card.
  // Uses the counts as shown, so it moves the moment a tile is tapped.
  _updateEmpties(beers) {
    const states = this._hass.states || {};
    const totals = {};
    for (const [entityId, stateObj] of Object.entries(states)) {
      if (!entityId.startsWith('number.')) continue;
      const attrs = stateObj.attributes || {};
      if (attrs.bottle_stock_entity_type !== 'total') continue;
      const size = _size(attrs.size);
      const total = this._displayCount(entityId, Number.parseInt(stateObj.state, 10) || 0);
      totals[size] = { entityId, total };
    }
    const want = Boolean(this._config.show_empties && Object.keys(totals).length);
    if (want !== Boolean(this._emptiesTile)) {
      this._emptiesTile = want ? this._makeEmptiesTile() : null;
      this._layout();
    }
    if (!want) {
      this._empties = null;
      return;
    }
    this._empties = SIZES.filter((size) => totals[size]).map((size) => {
      const full = beers.reduce((sum, beer) => sum + Math.max(0, (beer.sizes[size] || {}).count || 0), 0);
      const { entityId, total } = totals[size];
      return { size, entityId, total, full, empty: total - full };
    });
    // A size you neither own nor have bottled is left off.
    const shown = this._empties.filter((line) => line.total > 0 || line.full > 0);
    const parts = shown.map((line) => ({
      text: line.total > 0 ? `${line.empty}/${line.total}` : '–',
      size: line.size,
      cls: line.total > 0 && line.empty < 0 ? 'out' : '',
    }));
    if (!parts.length) parts.push({ text: '–', size: '', cls: '' });
    const count = this._emptiesTile.lastChild;
    _paintParts(count, parts);
    count.classList.toggle('stack', parts.length > 1);
    const said = shown.map((line) => (line.total > 0
      ? `${line.size} ml: ${line.empty} of ${line.total} empty`
      : `${line.size} ml: total not set`));
    this._emptiesTile.setAttribute('aria-label', `Empties. ${said.join('. ') || 'Total not set'}. Tap to set the totals.`);
  }

  _makeEmptiesTile() {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'tile empties';
    tile.dataset.key = EMPTIES_KEY;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = 'Empties';
    const count = document.createElement('span');
    count.className = 'count';
    tile.append(name, count);
    tile.addEventListener('animationend', () => tile.classList.remove('flash', 'flash-bad'));
    return tile;
  }

  _rebuildTiles(beers) {
    const next = new Map();
    for (const beer of beers) {
      let tile = this._tiles.get(beer.key);
      if (!tile) {
        tile = document.createElement('button');
        tile.type = 'button';
        tile.className = 'tile';
        tile.dataset.key = beer.key;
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
      next.set(beer.key, tile);
    }
    this._tiles = next;
    this._order = beers.map((b) => b.key);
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
    const low = this._config.low_stock;
    const shown = this._shownSizes(beer);
    _paintParts(count, shown.map((size) => {
      const n = beer.sizes[size].count;
      return { text: String(n), size, cls: n <= 0 ? 'out' : n <= low ? 'low' : '' };
    }));
    count.classList.toggle('two', shown.length > 1);
    tile.classList.toggle('out', beer.count <= 0);
    const said = shown.map((size) => `${beer.sizes[size].count} of ${size} ml`).join(' and ');
    const action = beer.inUse.length > 1 ? 'Tap to pick a size' : 'Tap to take one';
    tile.setAttribute('aria-label', `${label}: ${said}${beer.conditioning ? ', conditioning' : ''}. ${action}, hold for more.`);
    tile._beer = beer;
  }

  // Pick the column count that gives the biggest tiles, then lay tiles out in
  // rows so a short last row stretches to fill the width.
  _layout() {
    const order = this._emptiesTile ? [...this._order, EMPTIES_KEY] : this._order;
    const tileFor = (key) => (key === EMPTIES_KEY ? this._emptiesTile : this._tiles.get(key));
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
      for (const key of order.slice(index, index + size)) row.append(tileFor(key));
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
        this._openDialog(tile.dataset.key);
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
    this._take(press.tile.dataset.key);
  }

  _onContextMenu(event) {
    // Right click, the menu key, or a browser's own long-press: open the menu.
    event.preventDefault();
    const tile = this._tileFrom(event);
    if (!tile) return;
    if (this._press) this._press.held = true;
    this._openDialog(tile.dataset.key);
  }

  _onKeyboardClick(event) {
    if (event.detail !== 0) return; // pointer clicks are handled above
    const tile = this._tileFrom(event);
    if (tile) this._take(tile.dataset.key);
  }

  _cancelPress() {
    if (!this._press) return;
    clearTimeout(this._press.timer);
    this._press.tile.classList.remove('pressing');
    this._press = null;
  }

  _take(key) {
    if (key === EMPTIES_KEY) {
      this._openDialog(EMPTIES_KEY);
      return;
    }
    const tile = this._tiles.get(key);
    if (!tile || !tile._beer) return;
    const beer = tile._beer;
    if (beer.inUse.length > 1) {
      this._openPicker(key);
      return;
    }
    this._takeSize(key, beer.inUse[0] || this._shownSizes(beer)[0]);
  }

  _takeSize(key, size) {
    const tile = this._tiles.get(key);
    const part = tile && tile._beer && tile._beer.sizes[size];
    if (!part || part.count <= 0) {
      if (tile) this._flash(tile, false);
      this._haptic('failure');
      return;
    }
    this._lastSize.set(key, size);
    this._setOptimistic(part.entityId, part.count - 1);
    this._flash(tile, true);
    this._haptic('light');
    this._adjust(part.entityId, -1);
  }

  _setOptimistic(entityId, value) {
    this._optimistic.set(entityId, { value, until: Date.now() + OPTIMISTIC_TTL_MS });
    // Repaint from the shown counts: the tile and Empties follow at once.
    this._update(false);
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
    for (const tile of this._tiles.values()) {
      if (tile._beer && Object.values(tile._beer.sizes).some((part) => part.entityId === entityId)) {
        this._flash(tile, false);
      }
    }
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

  // ---- Size picker --------------------------------------------------------
  // A beer with bottles left in both sizes: the tap asks which one you took,
  // with buttons as big as the card. It closes itself if left alone.

  _openPicker(key) {
    this._closePicker();
    this._picker = {
      key,
      opened: Date.now(),
      timer: setTimeout(() => this._closePicker(), PICKER_TIMEOUT_MS),
    };
    this._pickerEl.hidden = false;
    this._paintPicker();
  }

  _closePicker() {
    if (!this._picker) return;
    clearTimeout(this._picker.timer);
    this._picker = null;
    this._pickerEl.hidden = true;
  }

  _paintPicker() {
    const tile = this._tiles.get(this._picker.key);
    const beer = tile && tile._beer;
    if (!beer || beer.inUse.length < 2) {
      this._closePicker();
      return;
    }
    const title = this._pickerEl.querySelector('.p-title');
    title.textContent = beer.name;
    title.setAttribute('style', _capColorStyle(beer.capColor));
    for (const button of this._pickerEl.querySelectorAll('button[data-size]')) {
      const part = beer.sizes[button.dataset.size];
      button.hidden = !part || part.count <= 0;
      if (part) button.querySelector('.p-left').textContent = `${part.count} left`;
    }
  }

  _onPickerClick(event) {
    if (!this._picker) return;
    // Ignore a click that lands within moments of opening: it is the tap
    // that opened the picker, not a choice.
    if (Date.now() - this._picker.opened < PICKER_GUARD_MS) return;
    const button = event.target.closest('button[data-size]');
    const { key } = this._picker;
    this._closePicker();
    if (button) this._takeSize(key, button.dataset.size);
  }

  // ---- Hold menu ----------------------------------------------------------

  _openDialog(key) {
    if (this._dialog && this._dialog.key === key) return;
    this._closePicker();
    if (key === EMPTIES_KEY) {
      if (!this._empties || !this._empties.length) return;
      const line = this._empties.find((l) => l.total > 0 || l.full > 0) || this._empties[0];
      this._dialog = { key, mode: 'total', size: line.size, value: _totalStart(line) };
    } else {
      const tile = this._tiles.get(key);
      if (!tile || !tile._beer) return;
      const beer = tile._beer;
      const last = this._lastSize.get(key);
      const size = last && beer.inUse.includes(last) ? last : this._shownSizes(beer)[0];
      this._dialog = { key, mode: 'beer', size, value: beer.sizes[size].count };
    }
    this._backdrop.hidden = false;
    this._paintDialog();
  }

  _closeDialog() {
    this._stopRepeat();
    this._dialog = null;
    this._backdrop.hidden = true;
  }

  _switchSize(size) {
    const dialog = this._dialog;
    if (!dialog || dialog.size === size) return;
    if (dialog.mode === 'total') {
      const line = (this._empties || []).find((l) => l.size === size);
      if (!line) return;
      dialog.value = _totalStart(line);
    } else {
      const tile = this._tiles.get(dialog.key);
      const part = tile && tile._beer && tile._beer.sizes[size];
      if (!part) return;
      dialog.value = part.count;
    }
    dialog.size = size;
    this._paintDialog();
  }

  _paintDialog() {
    const root = this._backdrop;
    const dialog = this._dialog;
    const totalMode = dialog.mode === 'total';
    root.querySelector('.dialog').classList.toggle('total-mode', totalMode);
    let has;
    if (totalMode) {
      if (!this._empties || !this._empties.some((l) => l.size === dialog.size)) {
        this._closeDialog();
        return;
      }
      root.querySelector('.d-title').textContent = 'Total bottles';
      has = (size) => this._empties.some((l) => l.size === size);
    } else {
      const tile = this._tiles.get(dialog.key);
      const beer = tile && tile._beer;
      if (!beer || !beer.sizes[dialog.size]) {
        this._closeDialog();
        return;
      }
      root.querySelector('.d-title').textContent = beer.name;
      const full = beer.sizes[dialog.size].defaultStock;
      root.querySelector('.d-full').textContent = String(full);
      root.querySelector('[data-act="full"]').hidden = full <= 0;
      has = (size) => Boolean(beer.sizes[size]);
    }
    const buttons = [...root.querySelectorAll('.sizes button')];
    for (const button of buttons) {
      button.hidden = !has(button.dataset.size);
      button.classList.toggle('on', button.dataset.size === dialog.size);
      button.setAttribute('aria-pressed', String(button.dataset.size === dialog.size));
    }
    root.querySelector('.sizes').hidden = buttons.filter((b) => !b.hidden).length < 2;
    root.querySelector('.d-value').textContent = String(dialog.value);
    root.querySelector('.d-set').textContent = String(dialog.value);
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
    const { size, value } = this._dialog;
    const line = (this._empties || []).find((l) => l.size === size);
    this._closeDialog();
    if (act !== 'set' || !line) return;
    this._setOptimistic(line.entityId, value);
    this._setValue(line.entityId, value);
    if (this._emptiesTile) this._flash(this._emptiesTile, true);
  }

  _onDialogAction(event) {
    const button = event.target.closest('button[data-act]');
    if (!button || !this._dialog) return;
    if (this._dialog.mode === 'total') {
      this._onTotalAction(button.dataset.act);
      return;
    }
    const { key, size, value: chosen } = this._dialog;
    const tile = this._tiles.get(key);
    const part = tile && tile._beer && tile._beer.sizes[size];
    const act = button.dataset.act;
    this._closeDialog();
    if (!part || act === 'close') return;
    if (act === 'undo') {
      this._setOptimistic(part.entityId, part.count + 1);
      this._flash(tile, true);
      this._adjust(part.entityId, 1);
    } else if (act === 'set' || act === 'full') {
      const value = act === 'full' ? part.defaultStock : chosen;
      this._setOptimistic(part.entityId, value);
      this._flash(tile, true);
      this._setValue(part.entityId, value);
    }
  }
}

// Bottle sizes in ml, main first. Matches the integration's SIZES.
const SIZES = ['500', '330'];
const PICKER_TIMEOUT_MS = 5000;
const PICKER_GUARD_MS = 250;

function _size(value) {
  const size = String(value ?? '');
  return SIZES.includes(size) ? size : SIZES[0];
}

// Not set yet: start from the full bottles, the least it can be.
function _totalStart(line) {
  return line.total > 0 ? line.total : line.full;
}

// Render counts as parts: a big number with a small size label under it.
function _paintParts(container, parts) {
  const sig = parts.map((p) => `${p.text}|${p.size}|${p.cls}`).join(';');
  if (container._sig === sig) return;
  container._sig = sig;
  container.replaceChildren(...parts.map((p) => {
    const part = document.createElement('span');
    part.className = p.cls ? `part ${p.cls}` : 'part';
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = p.text;
    part.append(num);
    if (p.size) {
      const label = document.createElement('span');
      label.className = 'sz';
      label.textContent = `${p.size} ml`;
      part.append(label);
    }
    return part;
  }));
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
  .tile.empties .count { font-style: italic; flex-direction: column; align-items: center; font-size: clamp(16px, min(40cqh, 24cqw), 200px); }
  .tile.empties .count.stack { gap: 3cqh; font-size: clamp(12px, min(22cqh, 18cqw), 160px); }
  .tile.empties .part { flex-direction: row; align-items: baseline; gap: 0.3em; }
  .tile.empties .sz { margin-top: 0; }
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
    display: flex;
    align-items: flex-start;
    justify-content: center;
    gap: 14cqw;
    font-size: clamp(20px, min(40cqh, 40cqw), 260px);
    font-weight: 700;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }
  /* Two sizes side by side: each number gets half the width. */
  .count.two { font-size: clamp(16px, min(36cqh, 24cqw), 200px); }
  .part { display: flex; flex-direction: column; align-items: center; }
  .num { line-height: 1; }
  .sz {
    margin-top: 2px;
    font-size: clamp(9px, 9cqmin, 30px);
    font-weight: 500;
    font-style: normal;
    white-space: nowrap;
    opacity: 0.7;
  }
  .part.low .num { color: var(--warning-color, #ffa600); }
  .tile.out { opacity: 0.45; }
  .part.out .num { color: var(--error-color, #db4437); }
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
  .sizes {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 3cqmin;
  }
  .dialog .sizes button { min-height: 36px; }
  .dialog .sizes button.on {
    background: var(--primary-color);
    color: var(--text-primary-color, #fff);
  }
  .picker {
    position: absolute;
    inset: 0;
    z-index: 2;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: ${GAP_PX}px;
    padding: ${GAP_PX}px;
    background: var(--card-background-color, #1c1c1c);
    container-type: size;
  }
  .p-title {
    font-size: clamp(14px, 9cqh, 40px);
    font-weight: 600;
    text-align: center;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .p-sizes {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    gap: ${GAP_PX}px;
  }
  .p-sizes button {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4cqh;
    border: none;
    border-radius: 12px;
    font: inherit;
    color: var(--primary-text-color);
    background: var(--bottle-stock-tile-color, rgba(var(--rgb-primary-color, 3, 169, 244), 0.14));
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  .p-sizes button:active { background: var(--success-color, #43a047); }
  .p-size { font-size: clamp(20px, min(22cqh, 12cqw), 120px); font-weight: 700; }
  .p-left { font-size: clamp(12px, min(10cqh, 6cqw), 48px); opacity: 0.75; }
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
