const state = {
  cards: [],
  stores: [],
  ownedCardIds: new Set(),
  lastQuery: '',
  expandedCardId: null,
  cardOrder: [],
  searchCounts: new Map(), // normalized store名 -> {name, count} (「よく使う店」の算出に使う)
  storeIndex: new Map(), // normalized name -> {name, category}
  categoryToStores: new Map(), // normalized category -> [store, ...]
  coupons: [], // {id, storeName, discount, cardName, source, expiresAt?, origin?('sync'なら自動同期分)}
  couponSync: { status: 'none' }, // 自動同期の状態(none / no-key / bad-key / ok)
  campaigns: [], // 期間中の期間限定キャンペーン(data/campaigns.json)
};

const TOP_STORES_LIMIT = 30;
const FAVORITE_STORES_LIMIT = 5; // 「よく使う店」チップに出す件数
const SEARCH_COUNTS_STORAGE_CAP = 50; // 検索回数の記録を際限なく増やさないための上限
const OWNERSHIP_KEY = 'cardOwnership';
const LEGACY_OWNED_CARDS_KEY = 'ownedCardIds';
const SEARCH_HISTORY_KEY = 'searchHistory'; // 中身は「直近の検索語配列」→「検索回数」に形式変更済み(下記loadSearchCountsで移行)
const COUPONS_KEY = 'coupons';
const COUPON_SYNC_KEY_STORAGE = 'couponSyncKey';
const COUPON_SYNC_META_KEY = 'couponSyncMeta';
// PCが起動していない・ログインが切れている等で同期が止まっていることに気付けるよう、
// これより古ければ警告を出す(同期自体は週1回の想定)。
const COUPON_SYNC_STALE_DAYS = 14;
// レジ前でよく使う実店舗のカテゴリを優先表示する順序。ここに無いカテゴリ
// (「ネット通販」等)は店舗数が多い順に後ろへ回す。
const CATEGORY_DISPLAY_PRIORITY = ['コンビニ', '飲食', 'スーパー', '家電量販店', 'ドラッグストア', 'ガソリンスタンド', '娯楽'];

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

// 絵文字はOS・機種ごとに見た目が変わって画面のトーンが揃わないため、線画のアイコンを使う。
const ICON_PATHS = {
  ticket: '<path d="M3 9V6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5V9a3 3 0 0 0 0 6v2.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5V15a3 3 0 0 0 0-6Z"/><path d="M15 8v8" stroke-dasharray="0.1 3.2"/>',
  spark: '<path d="M11 3.5l1.9 5.1 5.1 1.9-5.1 1.9L11 17.5l-1.9-5.1L4 10.5l5.1-1.9L11 3.5Z"/><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z"/>',
  sync: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  external: '<path d="M7 17 17 7M9 7h8v8"/>',
};

function icon(name, cls = 'ico') {
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
}

// カードの券面を小さく描いたもの。色はカードデータ(自前のJSON)由来。
function cardGlyph(card, size = '') {
  return `<span class="card-glyph${size ? ` ${size}` : ''}" style="--c:${escapeHtml(card.color)}" aria-hidden="true"></span>`;
}

// 「2027-03-31」→「3/31」
function shortDate(isoDate) {
  const [, m, d] = isoDate.split('-');
  return `${Number(m)}/${Number(d)}`;
}

// 全角/半角(英数字・カタカナ)や大文字/小文字の違いを吸収して比較できるようにする。
function normalizeText(s) {
  if (!s) return '';
  return s.normalize('NFKC').toLowerCase().trim();
}

async function loadData() {
  try {
    const [cardsRes, storesRes] = await Promise.all([
      fetch('data/cards.json'),
      fetch('data/stores.json'),
    ]);
    if (!cardsRes.ok || !storesRes.ok) return false;
    state.cards = await cardsRes.json();
    state.stores = await storesRes.json();
    return true;
  } catch {
    return false;
  }
}

// 検索を高速かつ安全に行うため、カードごとの店舗/カテゴリをMapに正規化しておく。
// (Mapを使うことで "constructor" のようなJSの予約語的なキーを店名検索しても
// プロトタイプ汚染で壊れない)
function buildIndexes() {
  state.storeIndex = new Map();
  state.categoryToStores = new Map();
  for (const store of state.stores) {
    state.storeIndex.set(normalizeText(store.name), store);
    if (!store.category || store.category === '未分類') continue;
    const normalizedCategory = normalizeText(store.category);
    if (!state.categoryToStores.has(normalizedCategory)) {
      state.categoryToStores.set(normalizedCategory, []);
    }
    state.categoryToStores.get(normalizedCategory).push(store);
  }

  for (const card of state.cards) {
    card.storeIndex = new Map();
    for (const [name, entry] of Object.entries(card.rates.stores)) {
      card.storeIndex.set(normalizeText(name), { name, rate: entry.rate, channel: entry.channel || 'store' });
    }
  }
}

// data/stores.jsonの大半(645店中475店)はポイントモール経由のスクレイピングで
// 集めたネット通販店で、レジ前の判断には使えない。sourceが'auto'でない
// (=作者が手入力した)51店だけが実店舗として意味を持つデータなので、
// 初期画面のチップやdatalist候補はここから作る。
function getRealStores() {
  return state.stores.filter((store) => store.source !== 'auto');
}

// 作者は自分の持ちカードを把握しているので、新しく追加されたカードもデフォルトはOFF
// (未所持)にする。既に明示的にON/OFFを選んだカードの状態はここでは一切触らない。
function loadOwnership() {
  let owned = new Set();
  try {
    const raw = localStorage.getItem(OWNERSHIP_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      owned = new Set(parsed.ownedCardIds || []);
    } else {
      // 旧形式(所持IDの配列のみ)からの移行。
      const legacyRaw = localStorage.getItem(LEGACY_OWNED_CARDS_KEY);
      if (legacyRaw) owned = new Set(JSON.parse(legacyRaw));
    }
  } catch {
    // 壊れた値は無視して初期状態から始める
  }
  return owned;
}

function saveOwnership() {
  localStorage.setItem(OWNERSHIP_KEY, JSON.stringify({ ownedCardIds: [...state.ownedCardIds] }));
}

function setCardOwned(cardId, owned) {
  if (owned) state.ownedCardIds.add(cardId);
  else state.ownedCardIds.delete(cardId);
  saveOwnership();
  renderCardList();
  renderResults(state.lastQuery);
}

// 「よく使う店」は検索回数で決める。以前は直近8件の履歴配列だったが、
// レジ前で毎回同じ数店しか使わない使い方だと「最近たまたま検索した店」より
// 「いつも検索する店」の方が有用なため、回数を積み上げる方式に変更した。
// 旧形式(検索語の配列)が残っていた場合は、各語を1回の検索として取り込む。
function loadSearchCounts() {
  const counts = new Map();
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        // 旧形式(直近の検索語を並べた配列)からの移行
        parsed.forEach((q) => {
          const key = normalizeText(q);
          if (key && !counts.has(key)) counts.set(key, { name: q, count: 1 });
        });
      } else if (parsed && typeof parsed === 'object') {
        Object.entries(parsed).forEach(([key, entry]) => {
          if (entry && typeof entry.name === 'string' && typeof entry.count === 'number') {
            counts.set(key, { name: entry.name, count: entry.count });
          }
        });
      }
    }
  } catch {
    // 壊れた値は無視して初期状態から始める
  }
  return counts;
}

function saveSearchCounts() {
  // 際限なく増え続けないよう、回数の多い上位だけ保持する
  const top = [...state.searchCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, SEARCH_COUNTS_STORAGE_CAP);
  state.searchCounts = new Map(top);
  const obj = {};
  state.searchCounts.forEach((entry, key) => { obj[key] = entry; });
  localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(obj));
}

function addSearchHistory(query) {
  const key = normalizeText(query);
  if (!key) return;
  const existing = state.searchCounts.get(key);
  if (existing) existing.count += 1;
  else state.searchCounts.set(key, { name: query, count: 1 });
  saveSearchCounts();
}

// 検索回数が多い順に上位N件を「よく使う店」として返す。
function getFavoriteStoreNames() {
  return [...state.searchCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, FAVORITE_STORES_LIMIT)
    .map((entry) => entry.name);
}

// クーポン(福利厚生サービス等)はログイン必須のサービスが多く自動取得できないため、
// ユーザー本人が知っているクーポンを手入力しておく機能。データは端末内のみに保存され、
// 登録した店舗を検索した時に還元率の結果と一緒に表示される(割引とカード還元は併用できる
// ことが多いため、両方見えるようにする)。
function loadCoupons() {
  try {
    const raw = localStorage.getItem(COUPONS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore malformed value
  }
  return [];
}

function saveCoupons() {
  localStorage.setItem(COUPONS_KEY, JSON.stringify(state.coupons));
}

function makeCouponId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function addCoupon(storeName, discount, cardName, source) {
  state.coupons.push({
    id: makeCouponId(),
    storeName,
    discount,
    cardName: cardName || null,
    source: source || null,
  });
  saveCoupons();
  renderCouponList();
}

function deleteCoupon(id) {
  state.coupons = state.coupons.filter((c) => c.id !== id);
  saveCoupons();
  renderCouponList();
}

function updateCoupon(id, updates) {
  const coupon = state.coupons.find((c) => c.id === id);
  if (!coupon) return;
  Object.assign(coupon, updates);
  saveCoupons();
  renderCouponList();
}

function todayString() {
  return new Date().toLocaleDateString('sv-SE'); // ローカル時刻の YYYY-MM-DD
}

// 自動同期のクーポンには有効期限が付いてくるので、切れたものは画面に出さない
// (同期が止まっている間に期限切れのクーポンを案内してしまうのを防ぐ)。
function getActiveCoupons() {
  const today = todayString();
  return state.coupons.filter((c) => !c.expiresAt || c.expiresAt >= today);
}

// --- ベネフィット・ワンのクーポン自動同期 ---
// PC側(scripts/coupon-sync.js + 定期実行タスク)がログイン済みのChromeでマイクーポンを読み、
// AES-GCMで暗号化した data/coupons.enc.json をリポジトリにpushする。リポジトリと
// GitHub Pagesは公開されているため、福利厚生の加入事実やクーポン内容が読めないよう
// 暗号文だけを置き、鍵は端末にだけ持たせる。

// PCに表示されるQRコードのURLの#以降に鍵が入っている。#以降(フラグメント)は
// サーバーに送信されないので、鍵がGitHub Pagesのアクセスログ等に残らない。
// 保存したらすぐURLから消し、画面共有やスクショで鍵が写り込まないようにする。
function captureSyncKeyFromUrl() {
  const match = location.hash.match(/sync-key=([A-Za-z0-9_-]+)/);
  if (!match) return false;
  localStorage.setItem(COUPON_SYNC_KEY_STORAGE, match[1]);
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}

function base64UrlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
}

async function decryptCouponSync(payload, keyText) {
  const key = await crypto.subtle.importKey('raw', base64UrlToBytes(keyText), 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(payload.iv) },
    key,
    base64UrlToBytes(payload.ct)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

function loadCouponSyncMeta() {
  try {
    const raw = localStorage.getItem(COUPON_SYNC_META_KEY);
    if (raw) return { status: 'ok', ...JSON.parse(raw) };
  } catch {
    // ignore malformed value
  }
  return { status: 'none' };
}

// 自動同期分(origin: 'sync')だけを丸ごと入れ替え、手入力・貼り付けで登録したものは残す。
// 通信できない時やファイルがまだ無い時は何もしない(前回同期した分がlocalStorageに残っている)。
async function syncCouponsFromServer() {
  let res;
  try {
    res = await fetch('data/coupons.enc.json', { cache: 'no-store' });
  } catch {
    return;
  }
  if (!res.ok) return;

  const keyText = localStorage.getItem(COUPON_SYNC_KEY_STORAGE);
  if (!keyText) {
    state.couponSync = { status: 'no-key' };
  } else {
    try {
      const data = await decryptCouponSync(await res.json(), keyText);
      const synced = (data.coupons || []).map((c, i) => ({
        id: `sync-${i}`,
        storeName: c.storeName,
        discount: c.discount,
        cardName: null,
        source: data.source || null,
        expiresAt: c.expiresAt || null,
        origin: 'sync',
      }));
      state.coupons = [...state.coupons.filter((c) => c.origin !== 'sync'), ...synced];
      saveCoupons();
      const today = todayString();
      const meta = { syncedAt: data.syncedAt, count: synced.filter((c) => !c.expiresAt || c.expiresAt >= today).length };
      localStorage.setItem(COUPON_SYNC_META_KEY, JSON.stringify(meta));
      state.couponSync = { status: 'ok', ...meta };
    } catch {
      state.couponSync = { status: 'bad-key' };
    }
  }

  renderCouponSyncStatus();
  renderCouponList();
  renderResults(state.lastQuery);
}

function renderCouponSyncStatus() {
  const el = document.getElementById('coupon-sync-status');
  if (!el) return;
  const sync = state.couponSync;
  if (sync.status === 'none') {
    el.innerHTML = '';
    return;
  }
  const banner = (warn, title, text) => `
    <div class="sync-banner${warn ? ' is-warn' : ''}" role="status">
      ${icon(warn ? 'alert' : 'sync')}
      <p><strong>${title}</strong>${text}</p>
    </div>`;
  if (sync.status === 'no-key') {
    el.innerHTML = banner(true, '同期の準備ができています', 'PCに表示される同期用QRコードを、このスマホで読み取ってください。');
    return;
  }
  if (sync.status === 'bad-key') {
    el.innerHTML = banner(true, '同期データを読めませんでした', 'PCで同期用QRコードを表示して、もう一度読み取ってください。');
    return;
  }
  const syncedDate = new Date(sync.syncedAt);
  const days = Math.floor((Date.now() - syncedDate.getTime()) / 86400000);
  const label = `${syncedDate.getMonth() + 1}/${syncedDate.getDate()}`;
  el.innerHTML = days >= COUPON_SYNC_STALE_DAYS
    ? banner(true, `同期が${days}日止まっています`, `最終更新は${label}。PCでベネフィット・ワンにログインした状態でClaudeアプリを開くと再開します。`)
    : banner(false, 'ベネフィット・ワンと自動同期中', `${label}に更新`);
}

// --- 期間限定キャンペーン(data/campaigns.json) ---
// クラウドの定期タスクが各社の公式サイトを調べて書き出す。AIが調べた情報なので、
// 還元率の順位(答え)には混ぜず、出典URLと期限付きの「参考情報」として添えるだけにする。
async function loadCampaigns() {
  try {
    const res = await fetch('data/campaigns.json', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const today = todayString();
    state.campaigns = (data.campaigns || []).filter((c) => c.cardId && c.start <= today && today <= c.end);
  } catch {
    return;
  }
  renderResults(state.lastQuery);
  renderCardList();
}

function isSafeUrl(url) {
  return typeof url === 'string' && /^https?:\/\//.test(url);
}

function campaignMatchesStore(campaign, normalizedStoreName) {
  return (campaign.stores || []).some((s) => {
    const n = normalizeText(s);
    return n !== '' && (n === normalizedStoreName || n.includes(normalizedStoreName) || normalizedStoreName.includes(n));
  });
}

// 持っているカードのキャンペーンのうち、その店が対象のもの
function getCampaignsForStore(normalizedStoreName) {
  if (!normalizedStoreName) return [];
  return state.campaigns.filter(
    (c) => state.ownedCardIds.has(c.cardId) && campaignMatchesStore(c, normalizedStoreName)
  );
}

function renderCampaignItemHtml(campaign, { showCardName }) {
  const card = state.cards.find((c) => c.id === campaign.cardId);
  const link = isSafeUrl(campaign.url)
    ? `<a href="${escapeHtml(campaign.url)}" target="_blank" rel="noopener noreferrer">公式ページ${icon('external')}</a>`
    : '';
  return `
    <div class="campaign-item">
      <span class="campaign-icon">${icon('spark')}</span>
      <div class="campaign-body">
        <p class="campaign-title">${escapeHtml(campaign.title)}</p>
        <p class="campaign-meta">
          ${showCardName && card ? `<span>${escapeHtml(card.name)}</span>` : ''}
          <span class="campaign-end">${escapeHtml(shortDate(campaign.end))}まで</span>
          ${link}
        </p>
        ${campaign.conditions ? `<p class="campaign-cond">${escapeHtml(campaign.conditions)}</p>` : ''}
      </div>
    </div>`;
}

// 完全一致するクーポンがあればそれを優先し、無ければ部分一致で探す。
// テキスト貼り付けで登録するため店名は正確な表記が入る前提で、あいまい一致
// (編集距離による救済)は不要になった。
function findCouponForStore(normalizedStoreName) {
  if (!normalizedStoreName) return null;
  const coupons = getActiveCoupons();

  const exact = coupons.find((c) => normalizeText(c.storeName) === normalizedStoreName);
  if (exact) return exact;

  return (
    coupons.find((c) => {
      const n = normalizeText(c.storeName);
      return n !== '' && (n.includes(normalizedStoreName) || normalizedStoreName.includes(n));
    }) || null
  );
}

// 自動同期分と手入力分は管理のされ方が違う(前者は同期のたびに丸ごと入れ替わる)ので、
// 見出しで分けて並べる。1件ずつに「自動同期」と付けるより、グループの見出しで1回伝える方が静か。
function renderCouponList() {
  const container = document.getElementById('coupon-list');
  if (!container) return;
  container.innerHTML = '';

  const coupons = getActiveCoupons();
  const summary = document.getElementById('coupons-summary');
  if (summary) summary.textContent = coupons.length > 0 ? `${coupons.length}件のクーポン` : '';

  if (coupons.length === 0) {
    container.innerHTML = `
      <div class="empty">
        <p class="empty-title">クーポンはまだありません</p>
        <p class="empty-text">登録したクーポンは、その店を検索した時と、トップの店チップに表示されます。</p>
      </div>`;
    return;
  }

  const groups = [
    { label: 'ベネフィット・ワン', items: coupons.filter((c) => c.origin === 'sync') },
    { label: '手入力', items: coupons.filter((c) => c.origin !== 'sync') },
  ].filter((g) => g.items.length > 0);

  groups.forEach((g) => {
    const section = document.createElement('section');
    section.innerHTML = `
      <h2 class="section-label"><span>${escapeHtml(g.label)}</span><span class="count">${g.items.length}</span></h2>
      <ul class="inset-list inset-panel"></ul>`;
    const ul = section.querySelector('ul');
    g.items.forEach((coupon) => {
      const li = document.createElement('li');
      renderCouponListItem(li, coupon);
      ul.appendChild(li);
    });
    container.appendChild(section);
  });
}

// 自動同期分は次の同期で丸ごと入れ替わるため、編集・削除しても元に戻ってしまう。
// 混乱を避けるため自動同期分には操作ボタンを出さない。
function renderCouponListItem(li, coupon) {
  const isSynced = coupon.origin === 'sync';
  const meta = [coupon.cardName, isSynced ? null : coupon.source].filter(Boolean).join(' · ');
  li.className = 'coupon-row';
  li.innerHTML = `
    <div class="row-main">
      <p class="row-title">${escapeHtml(coupon.storeName)}</p>
      <p class="coupon-discount">${escapeHtml(coupon.discount)}${meta ? ` · ${escapeHtml(meta)}` : ''}</p>
    </div>
    <div class="coupon-side">
      ${coupon.expiresAt ? `<span class="coupon-exp">${escapeHtml(shortDate(coupon.expiresAt))}まで</span>` : ''}
      ${isSynced ? '' : `
        <button type="button" class="icon-btn coupon-edit-btn" aria-label="${escapeHtml(coupon.storeName)}を編集">${icon('edit')}</button>
        <button type="button" class="icon-btn coupon-delete-btn" aria-label="${escapeHtml(coupon.storeName)}を削除">${icon('close')}</button>`}
    </div>
  `;
  if (isSynced) return;
  li.querySelector('.coupon-delete-btn').addEventListener('click', () => deleteCoupon(coupon.id));
  li.querySelector('.coupon-edit-btn').addEventListener('click', () => renderCouponEditForm(li, coupon));
}

function renderCouponEditForm(li, coupon) {
  li.className = 'coupon-row';
  li.innerHTML = `
    <div class="coupon-edit-form">
      <input type="text" class="coupon-edit-store" value="${escapeHtml(coupon.storeName)}" placeholder="店名" aria-label="店名">
      <input type="text" class="coupon-edit-discount" value="${escapeHtml(coupon.discount)}" placeholder="内容(例: 10%OFF)" aria-label="割引内容">
      <input type="text" class="coupon-edit-card" list="card-suggestions" value="${escapeHtml(coupon.cardName || '')}" placeholder="カード名(任意)" aria-label="カード名">
      <input type="text" class="coupon-edit-source" value="${escapeHtml(coupon.source || '')}" placeholder="入手元(任意)" aria-label="入手元">
      <div class="coupon-edit-actions">
        <button type="button" class="btn btn-secondary coupon-edit-cancel">キャンセル</button>
        <button type="button" class="btn btn-primary coupon-edit-save">保存</button>
      </div>
    </div>
  `;
  li.querySelector('.coupon-edit-save').addEventListener('click', () => {
    const storeName = li.querySelector('.coupon-edit-store').value.trim();
    const discount = li.querySelector('.coupon-edit-discount').value.trim();
    const cardName = li.querySelector('.coupon-edit-card').value.trim();
    const source = li.querySelector('.coupon-edit-source').value.trim();
    if (!storeName || !discount) return;
    updateCoupon(coupon.id, { storeName, discount, cardName: cardName || null, source: source || null });
  });
  li.querySelector('.coupon-edit-cancel').addEventListener('click', () => renderCouponListItem(li, coupon));
}

function initCouponForm() {
  const form = document.getElementById('coupon-add-form');
  if (!form) return;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const storeInput = document.getElementById('coupon-store-input');
    const discountInput = document.getElementById('coupon-discount-input');
    const cardInput = document.getElementById('coupon-card-input');
    const sourceInput = document.getElementById('coupon-source-input');

    const storeName = storeInput.value.trim();
    const discount = discountInput.value.trim();
    const cardName = cardInput.value.trim();
    const source = sourceInput.value.trim();
    if (!storeName || !discount) return;

    addCoupon(storeName, discount, cardName, source);
    form.reset();
    storeInput.focus();
  });
}

// ベネフィット・ワン等のクーポン一覧はログイン必須でアプリから自動取得できないため、
// PCブラウザ等でコピーしたテキストを貼り付けて一括登録する方式にしている
// (以前はスクショのOCR読み取りを試みたが、店名の漢字がスマホスクショの圧縮画質で
// 崩れて誤読が直らず、結局毎回手直しが必要だったため廃止した)。
// 区切り文字は貼り付け元によって表記が揺れる(| , タブ 全角スペース)ため、
// その行に含まれている区切り文字を優先順位付きで判定して使う。
const COUPON_IMPORT_DELIMITERS = ['|', '\t', '　', ','];

function splitCouponImportLine(line) {
  const delimiter = COUPON_IMPORT_DELIMITERS.find((d) => line.includes(d));
  if (!delimiter) return [line];
  return line.split(delimiter);
}

// 1行1件、「店名 | 内容 | 入手元 | カード名」の書式を想定してパースする。
// 店名・内容の2列に満たない行(区切りが無い/1列しか無い行)は判定できないためスキップし、
// 何件取り込めて何件スキップしたかを呼び出し元で表示できるようにしておく。
function parseCouponImportText(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  let skipped = 0;

  lines.forEach((line) => {
    const cols = splitCouponImportLine(line).map((c) => c.trim());
    const storeName = cols[0] || '';
    const discount = cols[1] || '';
    if (!storeName || !discount) {
      skipped += 1;
      return;
    }
    items.push({
      storeName,
      discount,
      source: cols[2] || null,
      cardName: cols[3] || null,
    });
  });

  return { items, skipped };
}

function importCoupons(items, mode) {
  // 「置き換える」は手入力・貼り付け分だけが対象。自動同期分は同期側で管理しているので残す。
  if (mode === 'replace') state.coupons = state.coupons.filter((c) => c.origin === 'sync');
  items.forEach((item) => {
    state.coupons.push({
      id: makeCouponId(),
      storeName: item.storeName,
      discount: item.discount,
      cardName: item.cardName || null,
      source: item.source || null,
    });
  });
  saveCoupons();
  renderCouponList();
}

function initCouponImport() {
  const textarea = document.getElementById('coupon-import-textarea');
  const btn = document.getElementById('coupon-import-btn');
  const status = document.getElementById('coupon-import-status');
  if (!textarea || !btn) return;

  btn.addEventListener('click', () => {
    const { items, skipped } = parseCouponImportText(textarea.value);
    if (items.length === 0) {
      status.textContent = skipped > 0
        ? `取り込める行がありませんでした(${skipped}行スキップ)。書式を確認してください。`
        : 'テキストを貼り付けてください。';
      return;
    }

    const modeInput = document.querySelector('input[name="coupon-import-mode"]:checked');
    const mode = modeInput ? modeInput.value : 'append';
    importCoupons(items, mode);

    status.textContent = `${items.length}件取り込みました${skipped > 0 ? `(${skipped}行スキップ)` : ''}。`;
    textarea.value = '';
  });
}

// レジ前で意味があるのは「実際にその店で使える還元率」だけなので、モール経由限定
// (channel: 'mall')の優待は「おすすめ」の根拠にしない。モール一致しかない場合は
// 基本還元率(matched: 'base')として扱いつつ、モール側の数字も別途返しておき、
// 「ネットで買うなら」セクションで参考表示できるようにする(情報自体は捨てない)。
// なお、店舗ごとのカテゴリからの還元率推定(旧categoryIndex)は、根拠がモール店舗の
// 数字であることが多く店頭の判断材料にならないため廃止した。
function rateForCard(card, normalizedQuery) {
  const storeMatch = card.storeIndex.get(normalizedQuery);
  if (storeMatch) {
    if (storeMatch.channel === 'mall') {
      return {
        rate: card.baseRate,
        note: card.baseNote || null,
        matched: 'base',
        mallRate: storeMatch.rate,
        mallNote: card.notes[storeMatch.name] || null,
      };
    }
    return { rate: storeMatch.rate, note: card.notes[storeMatch.name] || null, matched: 'store' };
  }
  return { rate: card.baseRate, note: card.baseNote || null, matched: 'base' };
}

function renderCategoryStores(normalizedCategory, container = document.getElementById('category-stores')) {
  if (!container) return;
  const stores = state.categoryToStores.get(normalizedCategory);
  if (!stores || stores.length === 0) {
    container.innerHTML = '';
    return;
  }
  // 実店舗(手入力データ)を優先して先頭に出し、その後にモール等の自動収集分を続ける。
  const sorted = [...stores].sort((a, b) => {
    const aReal = a.source !== 'auto';
    const bReal = b.source !== 'auto';
    if (aReal === bReal) return 0;
    return aReal ? -1 : 1;
  });
  const chips = sorted
    .map((s) => `<button type="button" class="chip" data-query="${escapeHtml(s.name)}">${escapeHtml(s.name)}</button>`)
    .join('');
  container.innerHTML = `
    <p class="section-label">この分類の店 — タップで個別に確認</p>
    <div class="chip-row">${chips}</div>
  `;
  container.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const storeName = chip.dataset.query;
      const input = document.getElementById('search-input');
      input.value = storeName;
      renderResults(storeName);
      addSearchHistory(storeName);
    });
  });
}

// 検索欄が空の時のトップ画面。ネット通販中心のデータに埋もれてしまわないよう、
// 実店舗(51件)だけをカテゴリ見出し付きのチップで並べる。「よく使う店」(検索回数上位)と、
// 登録済みクーポンの店(stores.jsonに無い店も含む)は特に見つけやすいよう優先的に出す。
function renderStoreChips() {
  const container = document.getElementById('store-chips');
  if (!container) return;

  const couponStoreNames = [...new Set(getActiveCoupons().map((c) => c.storeName))];
  const couponKeySet = new Set(couponStoreNames.map((n) => normalizeText(n)));
  const shownKeys = new Set();

  const groups = [];

  const favoriteNames = getFavoriteStoreNames();
  if (favoriteNames.length > 0) {
    groups.push({
      label: 'よく使う店',
      items: favoriteNames.map((name) => ({ name, hasCoupon: couponKeySet.has(normalizeText(name)) })),
    });
    favoriteNames.forEach((name) => shownKeys.add(normalizeText(name)));
  }

  const byCategory = new Map();
  getRealStores().forEach((store) => {
    const category = store.category || '未分類';
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(store);
  });
  const categoryNames = [...byCategory.keys()].sort((a, b) => {
    const ai = CATEGORY_DISPLAY_PRIORITY.indexOf(a);
    const bi = CATEGORY_DISPLAY_PRIORITY.indexOf(b);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    return byCategory.get(b).length - byCategory.get(a).length;
  });
  categoryNames.forEach((category) => {
    const items = byCategory.get(category).map((s) => ({ name: s.name, hasCoupon: couponKeySet.has(normalizeText(s.name)) }));
    items.forEach((it) => shownKeys.add(normalizeText(it.name)));
    groups.push({ label: category, items });
  });

  // ベネフィット・ワン等のクーポン登録店はstores.jsonに存在しないことが多く、
  // 上のセクションに出てこないまま忘れられがちなので、拾い漏れを最後に補う。
  const orphanCoupons = couponStoreNames.filter((name) => !shownKeys.has(normalizeText(name)));
  if (orphanCoupons.length > 0) {
    groups.push({ label: 'クーポン登録店', items: orphanCoupons.map((name) => ({ name, hasCoupon: true })) });
  }

  if (groups.length === 0) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = groups
    .map(
      (g) => `
        <div class="chip-group">
          <p class="section-label">${escapeHtml(g.label)}</p>
          <div class="chip-row">
            ${g.items
              .map((it) => {
                // 持っているカードの期間限定キャンペーンがある店も、クーポンと同様に目印を付けて
                // 「検索しないと気付かない」状態を避ける。
                const hasCampaign = getCampaignsForStore(normalizeText(it.name)).length > 0;
                const marks = `${it.hasCoupon ? icon('ticket') : ''}${hasCampaign ? icon('spark') : ''}`;
                const label = [it.hasCoupon ? 'クーポンあり' : '', hasCampaign ? '期間限定あり' : ''].filter(Boolean).join('・');
                const cls = `chip${it.hasCoupon ? ' chip-coupon' : ''}${hasCampaign ? ' chip-campaign' : ''}`;
                return `<button type="button" class="${cls}" data-query="${escapeHtml(it.name)}"${label ? ` aria-label="${escapeHtml(it.name)}(${label})"` : ''}>${marks}${escapeHtml(it.name)}</button>`;
              })
              .join('')}
          </div>
        </div>`
    )
    .join('');

  container.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const query = chip.dataset.query;
      const input = document.getElementById('search-input');
      input.value = query;
      renderResults(query);
      addSearchHistory(query);
    });
  });
}

// 1件の結果行(「他のカード」「基本還元率のみ」「ネットで買うなら」の一覧で使う簡易表示)
function renderResultRowHtml({ card, rate, note }) {
  return `
    <li class="row">
      ${cardGlyph(card, 'sm')}
      <div class="row-main">
        <p class="row-title">${escapeHtml(card.name)}</p>
        ${note ? `<p class="row-note">${escapeHtml(note)}</p>` : ''}
      </div>
      <span class="row-rate">${rate.toFixed(1)}%</span>
    </li>
  `;
}

// レジ前で欲しいのは「結局どれを出せばいいか」という1つの答えなので、
// 還元率が最も高いカード(同率なら上位2枚まで)を大きく1枚として表示する。
// 条件note・登録済みクーポンも「答えの一部」としてこの中に同居させる
// (以前は別々のバナーに分かれていて視線が2回動いてしまっていた)。
// 数字(何%か)を一番大きく見せ、カード名・条件の順に小さくしていく。
function renderAnswerCardHtml({ card, rate, note, matched }, coupon) {
  const isBase = matched === 'base';
  const [intPart, decPart] = rate.toFixed(1).split('.');
  let couponHtml = '';
  if (coupon) {
    const meta = [coupon.source, coupon.cardName].filter(Boolean).join(' · ');
    couponHtml = `
      <div class="answer-coupon">
        ${icon('ticket')}
        <p class="answer-coupon-text">${escapeHtml(coupon.discount)}${meta ? `<span class="answer-coupon-meta">${escapeHtml(meta)}</span>` : ''}</p>
      </div>`;
  }
  return `
    <article class="answer-card${isBase ? ' is-base' : ''}">
      <p class="answer-kicker">${isBase ? '店舗別の優待なし — 基本還元率でいちばん' : 'このカードで払う'}</p>
      <p class="answer-rate" aria-label="還元率${rate.toFixed(1)}パーセント">
        <span class="answer-rate-num">${intPart}.${decPart}</span><span class="answer-rate-unit">%</span>
      </p>
      <div class="answer-card-id">
        ${cardGlyph(card)}
        <p class="answer-card-name">${escapeHtml(card.name)}</p>
      </div>
      ${note ? `<p class="answer-note">${escapeHtml(note)}</p>` : ''}
      ${couponHtml}
    </article>
  `;
}

function renderAnswerBlock(query, shown, coupon, campaigns, category) {
  const wrap = document.createElement('div');
  wrap.className = 'answer-block';
  const campaignHtml = campaigns.length > 0
    ? `<div class="promo-list">
        <p class="section-label">期間限定</p>
        ${campaigns.map((c) => renderCampaignItemHtml(c, { showCardName: true })).join('')}
      </div>`
    : '';
  wrap.innerHTML = `
    <header class="result-head">
      ${category ? `<p class="eyebrow">${escapeHtml(category)}</p>` : ''}
      <h1 class="result-title">${escapeHtml(query)}</h1>
    </header>
    ${shown.map((r) => renderAnswerCardHtml(r, coupon)).join('')}
    ${campaignHtml}
  `;
  return wrap;
}

function disclosureSummaryHtml(title, count, note) {
  return `
    <summary>
      <span>${escapeHtml(title)}</span>
      ${count != null ? `<span class="count">${count}</span>` : ''}
      ${note ? `<span class="summary-note">${escapeHtml(note)}</span>` : ''}
      ${icon('chevron', 'chevron')}
    </summary>`;
}

// 答えとして表示しなかった残りのカード。matched === 'base'(基本還元率止まり)の
// カードは「基本還元率のみ」の見出しの下にまとめ、見る価値の高い順に並べる。
// (以前は二重の折りたたみにしていたが、開く操作が2回になるため1段にした)
function renderOtherCardsDetails(rest) {
  const normalResults = rest.filter((r) => r.matched !== 'base');
  const baseResults = rest.filter((r) => r.matched === 'base');
  const details = document.createElement('details');
  details.className = 'disclosure';
  details.innerHTML = `
    ${disclosureSummaryHtml('他のカード', rest.length)}
    ${normalResults.length > 0 ? `<ul class="inset-list">${normalResults.map((r) => renderResultRowHtml(r)).join('')}</ul>` : ''}
    ${baseResults.length > 0
      ? `<p class="list-sublabel">基本還元率のみ</p><ul class="inset-list">${baseResults.map((r) => renderResultRowHtml(r)).join('')}</ul>`
      : ''}
  `;
  return details;
}

// モール経由限定の還元率は、既定では隠して「ネットで買うなら」を開いた時だけ見せる。
function renderMallDetails(mallResults) {
  const details = document.createElement('details');
  details.className = 'disclosure';
  const rows = mallResults
    .map(({ card, mallRate, mallNote }) => renderResultRowHtml({ card, rate: mallRate, note: mallNote }))
    .join('');
  details.innerHTML = `
    ${disclosureSummaryHtml('ネットで買うなら', null, 'モール経由のみ')}
    <p class="list-hint">先にポイントモールを経由してアクセスした場合だけの還元率です。</p>
    <ul class="inset-list">${rows}</ul>
  `;
  return details;
}

// 持っているカードが1枚も無いと答えを出せないので、カード一覧へ案内する。
function renderNoCardsHtml() {
  return `
    <div class="empty">
      <p class="empty-title">まず、持っているカードを選びましょう</p>
      <p class="empty-text">オンにしたカードの中から、その店でいちばんお得な1枚を出します。</p>
      <button type="button" class="btn btn-primary" data-goto="cards">カードを選ぶ</button>
    </div>`;
}

function renderResults(query) {
  state.lastQuery = query;
  const list = document.getElementById('result-list');
  list.innerHTML = '';

  const ownedCards = state.cards.filter((card) => state.ownedCardIds.has(card.id));
  // 検索中は「どこで払う?」の見出しを隠し、店名を見出しにする
  document.getElementById('tab-search').classList.toggle('has-query', !!query);

  if (!query) {
    // 何も入力していない時は、レジ前でよく使う実店舗をチップで出す
    // (検索とカテゴリ閲覧は結局同じ「店を探す」機能なので、タブを分けずに1つにまとめてある)。
    renderCategoryStores('');
    if (ownedCards.length === 0) {
      // カードが無いと、どの店を選んでも答えが出せない。チップの壁の下に案内が
      // 埋もれないよう、チップの代わりに案内だけを出す。
      document.getElementById('store-chips').innerHTML = '';
      list.innerHTML = renderNoCardsHtml();
      return;
    }
    renderStoreChips();
    return;
  }

  document.getElementById('store-chips').innerHTML = '';

  if (ownedCards.length === 0) {
    list.innerHTML = renderNoCardsHtml();
    renderCategoryStores('');
    return;
  }

  const normalizedQuery = normalizeText(query);
  const storeEntry = state.storeIndex.get(normalizedQuery);
  const normalizedCategory = normalizeText(storeEntry ? storeEntry.category : query);

  renderCategoryStores('');

  const coupon = findCouponForStore(normalizedQuery);

  const results = ownedCards.map((card) => ({ card, ...rateForCard(card, normalizedQuery) }));
  const storeMatches = results.filter((r) => r.matched === 'store');
  const hasRealMatch = storeMatches.length > 0;
  // 実店舗の還元率が1件でもあればそれだけを「答え」の候補にする(モール限定や
  // 基本還元率が数字上たまたま高くても、店頭で使えない以上は答えにしない)。
  // 1件も無ければ、基本還元率が最も高いカードを答えとして示す。
  const candidatePool = hasRealMatch ? storeMatches : results;
  const bestRate = Math.max(...candidatePool.map((r) => r.rate));
  const bestResults = candidatePool.filter((r) => r.rate === bestRate);

  results.sort((a, b) => b.rate - a.rate);

  // 同率首位が3枚以上なら上位2枚だけを大きく見せ、残りは「他のカード」へ回す。
  const shown = bestResults.slice(0, 2);
  const shownIds = new Set(shown.map((r) => r.card.id));
  const rest = results.filter((r) => !shownIds.has(r.card.id));

  const answerBlock = renderAnswerBlock(
    query, shown, coupon, getCampaignsForStore(normalizedQuery), storeEntry ? storeEntry.category : null
  );
  list.appendChild(answerBlock);

  // 入力そのものが特定の店名に一致しなかった場合(=カテゴリ名として解釈された場合)のみ、
  // そのカテゴリに属する店舗一覧をチップで表示する。特定の店を検索した時は不要。
  // 「コンビニ」と打った人は具体的な店を選びたいので、見出しのすぐ下(答えより上)に出す。
  if (!storeEntry) {
    const chipsWrap = document.createElement('div');
    chipsWrap.className = 'category-chips';
    renderCategoryStores(normalizedCategory, chipsWrap);
    if (chipsWrap.innerHTML) answerBlock.querySelector('.result-head').after(chipsWrap);
  }

  if (rest.length > 0) {
    list.appendChild(renderOtherCardsDetails(rest));
  }

  const mallResults = results.filter((r) => r.mallRate != null).sort((a, b) => b.mallRate - a.mallRate);
  if (mallResults.length > 0) {
    list.appendChild(renderMallDetails(mallResults));
  }
}

function cardTopStores(card) {
  return Object.entries(card.rates.stores)
    .map(([name, entry]) => ({ name, rate: entry.rate, channel: entry.channel || 'store' }))
    .sort((a, b) => b.rate - a.rate)
    .slice(0, TOP_STORES_LIMIT);
}

function renderCardTopStoresHtml(card) {
  // 一覧では1行に省略している還元率の根拠(baseNote)は、ここで全文を出す。
  const noteHtml = card.baseNote ? `<p class="card-detail-note">${escapeHtml(card.baseNote)}</p>` : '';
  // 店舗を限定しない全店対象のキャンペーン等は検索結果に出す場所が無いため、カードの詳細に出す。
  const campaigns = state.campaigns.filter((c) => c.cardId === card.id);
  const campaignHtml = campaigns.length > 0
    ? `<div class="promo-list"><p class="section-label">期間限定</p>${campaigns.map((c) => renderCampaignItemHtml(c, { showCardName: false })).join('')}</div>`
    : '';
  const entries = cardTopStores(card);
  if (entries.length === 0) {
    return `<div class="card-detail">${noteHtml}${campaignHtml}<p class="empty-inline">店舗別の優待データはまだありません</p></div>`;
  }
  const hasMall = entries.some((e) => e.channel === 'mall');
  const rows = entries
    .map(
      ({ name, rate, channel }) => `
        <li>
          <span class="row-title">${escapeHtml(name)}${channel === 'mall' ? '<span class="tag tag-mall">モール</span>' : ''}</span>
          <span class="row-rate">${rate.toFixed(1)}%</span>
        </li>`
    )
    .join('');
  return `
    <div class="card-detail">
      ${noteHtml}
      ${campaignHtml}
      <p class="section-label"><span>還元率が高い店</span><span class="count">上位${entries.length}</span></p>
      <ul class="mini-list">${rows}</ul>
      ${hasMall ? '<p class="card-detail-hint">「モール」は、先にポイントモールを経由した時だけの還元率です。</p>' : ''}
    </div>
  `;
}

// 持っている(ON)カードが上に来る表示順を計算する。カード一覧タブを開いた時だけ再計算し、
// トグル操作のたびには並び替えない(指の下でカードが移動してしまうのを防ぐため)。
const CARD_TYPE_LABELS = { credit: 'クレジットカード', barcode: 'バーコード決済' };
const CARD_TYPE_ORDER = ['credit', 'barcode'];

function computeCardOrder() {
  state.cardOrder = [...state.cards]
    .sort((a, b) => {
      if (a.type !== b.type) return CARD_TYPE_ORDER.indexOf(a.type) - CARD_TYPE_ORDER.indexOf(b.type);
      const aOwned = state.ownedCardIds.has(a.id);
      const bOwned = state.ownedCardIds.has(b.id);
      if (aOwned === bOwned) return 0;
      return aOwned ? -1 : 1;
    })
    .map((c) => c.id);
}

function renderCardList() {
  const list = document.getElementById('card-list');
  list.innerHTML = '';

  const cardsById = new Map(state.cards.map((c) => [c.id, c]));
  const orderedCards = state.cardOrder.map((id) => cardsById.get(id)).filter(Boolean);

  const summary = document.getElementById('cards-summary');
  if (summary) {
    const ownedCount = state.cards.filter((c) => state.ownedCardIds.has(c.id)).length;
    summary.textContent = ownedCount > 0
      ? `${ownedCount}枚を使用中。名前をタップすると、得する店が見られます。`
      : '持っているカードをオンにしてください。';
  }

  // 種類(クレジットカード/バーコード決済)ごとに、1枚の面へ細線区切りで並べる
  const groups = new Map();
  orderedCards.forEach((card) => {
    if (!groups.has(card.type)) groups.set(card.type, []);
    groups.get(card.type).push(card);
  });

  groups.forEach((cards, type) => {
    const ownedInGroup = cards.filter((c) => state.ownedCardIds.has(c.id)).length;
    const groupLi = document.createElement('li');
    groupLi.innerHTML = `
      <h2 class="section-label"><span>${escapeHtml(CARD_TYPE_LABELS[type] || type)}</span><span class="count">${ownedInGroup} / ${cards.length}</span></h2>
      <ul class="inset-list inset-panel"></ul>`;
    const ul = groupLi.querySelector('ul');

    cards.forEach((card) => {
      const owned = state.ownedCardIds.has(card.id);
      const expanded = state.expandedCardId === card.id;
      const li = document.createElement('li');
      // 根拠の長文(baseNote)は1行に収まらず途中で切れて読めないので、一覧では「条件あり」とだけ出し、
      // 全文はタップして開いた詳細で読めるようにする。
      const note = `基本 ${card.baseRate.toFixed(1)}%${card.baseNote ? ' · 条件あり' : ''}`;
      li.className = expanded ? 'is-expanded' : '';
      li.innerHTML = `
        <div class="card-row${owned ? '' : ' is-off'}">
          <button type="button" class="card-row-info" data-card-id="${card.id}" aria-expanded="${expanded}">
            ${cardGlyph(card)}
            <span class="row-main">
              <span class="row-title">${escapeHtml(card.name)}</span>
              <span class="row-note">${escapeHtml(note)}</span>
            </span>
          </button>
          <label class="switch" aria-label="${escapeHtml(card.name)}を持っている">
            <input type="checkbox" data-card-id="${card.id}" ${owned ? 'checked' : ''}>
            <span class="switch-track"><span class="switch-thumb"></span></span>
          </label>
        </div>
        ${expanded ? renderCardTopStoresHtml(card) : ''}
      `;
      ul.appendChild(li);
    });
    list.appendChild(groupLi);
  });

  list.querySelectorAll('input[type="checkbox"]').forEach((checkbox) => {
    checkbox.addEventListener('change', (e) => {
      setCardOwned(e.target.dataset.cardId, e.target.checked);
    });
  });

  list.querySelectorAll('.card-row-info').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const cardId = e.currentTarget.dataset.cardId;
      state.expandedCardId = state.expandedCardId === cardId ? null : cardId;
      renderCardList();
    });
  });
}

// datalistの候補は実店舗(51件)だけに絞る。ネット通販店を含む645件全部を出すと、
// 店頭で店名を打っている時にモール店名の候補ばかり出てきて邪魔になるため。
function populateSuggestions() {
  const datalist = document.getElementById('store-suggestions');
  datalist.innerHTML = getRealStores().map((s) => `<option value="${escapeHtml(s.name)}">`).join('');

  const cardDatalist = document.getElementById('card-suggestions');
  if (cardDatalist) {
    cardDatalist.innerHTML = state.cards.map((c) => `<option value="${escapeHtml(c.name)}">`).join('');
  }
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

function initTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset.tab);
      window.scrollTo(0, 0);
      if (btn.dataset.tab === 'cards') {
        computeCardOrder();
        renderCardList();
      }
      // クーポンタブで追加・削除した内容を、店チップの目印や検索結果にすぐ反映する
      if (btn.dataset.tab === 'search') renderResults(state.lastQuery);
    });
  });
}

function initSearch() {
  const input = document.getElementById('search-input');
  input.addEventListener('input', () => renderResults(input.value.trim()));
  input.addEventListener('keydown', (e) => {
    // blur()すると値が変わっていればchangeイベントが発火し、下のハンドラで
    // 検索回数がカウントされる。ここで直接addSearchHistoryも呼ぶと
    // 1回のEnterで2重にカウントされてしまうため呼ばない。
    if (e.key === 'Enter') input.blur();
  });
  // datalist(店舗候補)から選んだ時、またはEnterで確定(blur)した時に発火する
  input.addEventListener('change', () => {
    const query = input.value.trim();
    if (query) addSearchHistory(query);
  });
}

function showLoadError() {
  const main = document.querySelector('main');
  main.innerHTML = `
    <div class="empty load-error">
      <p class="empty-title">データを読み込めませんでした</p>
      <p class="empty-text">通信環境を確認して、もう一度お試しください。</p>
      <button id="retry-btn" type="button" class="btn btn-primary">再読み込み</button>
    </div>
  `;
  document.getElementById('retry-btn').addEventListener('click', () => location.reload());
}

async function main() {
  const ok = await loadData();
  if (!ok) {
    showLoadError();
    return;
  }

  buildIndexes();
  document.querySelector('main').classList.remove('is-loading');

  state.ownedCardIds = loadOwnership();
  saveOwnership();

  state.searchCounts = loadSearchCounts();
  saveSearchCounts();
  state.coupons = loadCoupons();
  captureSyncKeyFromUrl();
  state.couponSync = loadCouponSyncMeta();

  initTabs();
  initSearch();
  initCouponForm();
  initCouponImport();
  populateSuggestions();
  computeCardOrder();
  renderCardList();
  renderResults('');
  renderCouponList();
  renderCouponSyncStatus();

  // 同期済みクーポン・キャンペーンは補助情報なので、画面を先に出してから裏で取りに行く
  // (読み込み失敗やオフラインでも、メインの還元率表示には影響させない)。
  syncCouponsFromServer();
  loadCampaigns();
  // アプリを開いたままQRコードのURLを開くと、#以降だけが変わってページは再読み込みされない。
  // その場合も鍵を受け取ってすぐ同期する。
  window.addEventListener('hashchange', () => {
    if (captureSyncKeyFromUrl()) syncCouponsFromServer();
  });

  document.addEventListener('click', (e) => {
    // 空の状態の「カードを選ぶ」ボタン
    const goto = e.target.closest('[data-goto="cards"]');
    if (goto) {
      switchTab('cards');
      computeCardOrder();
      renderCardList();
      window.scrollTo(0, 0);
      return;
    }
    // キャンペーンの条件は2行で省略しているので、タップで全文を開閉する(リンクは除く)
    const campaign = e.target.closest('.campaign-item');
    if (campaign && !e.target.closest('a')) campaign.classList.toggle('is-open');
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('service-worker.js').catch(() => {});
  }
}

main();
