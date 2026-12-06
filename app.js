// 農會路線推薦地圖 — 前端邏輯（純前端，無金鑰）
// 資料流程：使用者輸入起點/終點文字 -> Nominatim 轉座標 -> OSRM 取路線（失敗則退回直線）
// -> 在靜態資料庫 data/farmer_associations.json 中依路線距離挑選最多 5 筆 -> 畫地圖與清單

const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const OSRM_URL = "https://router.project-osrm.org/route/v1/driving";
const APP_USER_AGENT = "mymap-farmer-associations/1.0 (local dev tool; no contact configured)";

const BUFFER_STEPS_KM = [15, 30, 50];
const ENDPOINT_FALLBACK_KM = 20;
const MAX_RESULTS = 5;
const LOW_CONFIDENCE_IMPORTANCE = 0.05;
// 低於這個信心度幾乎可以肯定是不相關的雜訊配對（例如把「台南左營」誤配到台南某家
// 攝影工作室），直接當作「找不到」處理，而不是只顯示警告後仍然套用錯誤的座標。
const GARBAGE_IMPORTANCE = 0.002;

// 台灣 22 個縣市（用「台」而非「臺」，比對時會把輸入與 Nominatim 回傳的「臺」都正規化成「台」）。
// 用來偵測「輸入文字裡提到的縣市」跟「Nominatim 實際配對到的縣市」兜不起來的情況，
// 例如使用者打「台南左營」，但左營區其實屬於高雄市、不屬於台南市。
const TAIWAN_COUNTIES = [
  "台北市", "新北市", "桃園市", "台中市", "台南市", "高雄市",
  "基隆市", "新竹市", "新竹縣", "苗栗縣", "彰化縣", "南投縣", "雲林縣",
  "嘉義市", "嘉義縣", "屏東縣", "宜蘭縣", "花蓮縣", "台東縣",
  "澎湖縣", "金門縣", "連江縣",
];

const state = {
  map: null,
  routeLayer: null,
  markersLayer: null,
  dataset: [],
};

const el = {
  form: document.getElementById("route-form"),
  origin: document.getElementById("origin-input"),
  destination: document.getElementById("destination-input"),
  submitBtn: document.getElementById("search-btn"),
  banner: document.getElementById("status-banner"),
  resultsList: document.getElementById("results-list"),
};

init();

async function init() {
  state.map = L.map("map", { scrollWheelZoom: true }).setView([23.9738, 120.9820], 7);
  // 注意：tile.openstreetmap.org 的使用政策明文禁止第三方 App 直接使用（僅供 OSM
  // 官方網站本身與低量開發測試），實測也確實會被擋下。CARTO 的免費底圖目前也已
  // 改成需要 API key（實測回傳的是「API KEY REQUIRED」提示圖，不是真正的圖磚）。
  // 改用 Esri 的 World Street Map 圖磚服務，實測可正常取得圖磚、不需要金鑰。
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
    attribution: "Tiles &copy; Esri &mdash; Source: Esri, DeLorme, NAVTEQ, USGS, Intermap, iPC, NRCAN, Esri Japan, METI, Esri China (Hong Kong), Esri (Thailand), TomTom",
    maxZoom: 19,
  }).addTo(state.map);

  state.routeLayer = L.layerGroup().addTo(state.map);
  state.markersLayer = L.layerGroup().addTo(state.map);

  await loadDataset();

  el.form.addEventListener("submit", onSubmit);
}

async function loadDataset() {
  try {
    const res = await fetch("data/farmer_associations.json");
    if (!res.ok) throw new Error("dataset fetch failed: " + res.status);
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) throw new Error("dataset is empty");
    state.dataset = data;
    return true;
  } catch (err) {
    console.error(err);
    state.dataset = [];
    showBanner("error", "無法載入農會資料庫（data/farmer_associations.json），請確認是用本機伺服器開啟此頁面，而不是直接雙擊 index.html，然後重新整理頁面再試一次。");
    return false;
  }
}

async function onSubmit(event) {
  event.preventDefault();
  hideBanner();
  clearResults();

  const originText = el.origin.value.trim();
  const destinationText = el.destination.value.trim();

  if (!originText || !destinationText) return;

  if (state.dataset.length === 0) {
    setLoading(true);
    const ok = await loadDataset();
    setLoading(false);
    if (!ok) return; // loadDataset() 已經顯示明確的錯誤訊息，不要誤導成「找不到資料」
  }

  const notices = [];
  if (normalizePlace(originText) === normalizePlace(destinationText)) {
    notices.push("起點與終點相同，將改為顯示該地點附近的特色農會。");
  }

  setLoading(true);
  try {
    const originPoint = await geocodePlace(originText);
    if (!originPoint) {
      showBanner("error", `找不到起點「${originText}」，請確認地名是否正確（建議加上縣市，例如「宜蘭縣五結鄉」）。`);
      return;
    }
    const originMismatch = checkCountyMismatch(originText, originPoint);
    if (originMismatch) {
      showBanner("error", "起點：" + originMismatch);
      return;
    }
    if (typeof originPoint.importance === "number" && originPoint.importance < GARBAGE_IMPORTANCE) {
      showBanner("error", `找不到起點「${originText}」：比對到的結果（${originPoint.displayName}）信心度極低，很可能不是您要的地點。請輸入更明確的地名（例如加上鄉鎮市區與縣市）。`);
      return;
    }

    await sleep(1000); // Nominatim 使用政策：請求間至少間隔 1 秒

    const destinationPoint = await geocodePlace(destinationText);
    if (!destinationPoint) {
      showBanner("error", `找不到終點「${destinationText}」，請確認地名是否正確（建議加上縣市）。`);
      return;
    }
    const destinationMismatch = checkCountyMismatch(destinationText, destinationPoint);
    if (destinationMismatch) {
      showBanner("error", "終點：" + destinationMismatch);
      return;
    }
    if (typeof destinationPoint.importance === "number" && destinationPoint.importance < GARBAGE_IMPORTANCE) {
      showBanner("error", `找不到終點「${destinationText}」：比對到的結果（${destinationPoint.displayName}）信心度極低，很可能不是您要的地點。請輸入更明確的地名（例如加上鄉鎮市區與縣市）。`);
      return;
    }

    if (typeof originPoint.importance === "number" && originPoint.importance < LOW_CONFIDENCE_IMPORTANCE) {
      notices.push(`起點「${originText}」比對信心度偏低，查到的地點可能不是您預期的位置，請確認地圖上的起點標記是否正確。`);
    }
    if (typeof destinationPoint.importance === "number" && destinationPoint.importance < LOW_CONFIDENCE_IMPORTANCE) {
      notices.push(`終點「${destinationText}」比對信心度偏低，查到的地點可能不是您預期的位置，請確認地圖上的終點標記是否正確。`);
    }

    const sameSpot = normalizePlace(originText) === normalizePlace(destinationText);

    let routeLine = null;
    let usedFallback = false;
    if (!sameSpot) {
      try {
        routeLine = await fetchRoute(originPoint, destinationPoint);
      } catch (err) {
        console.warn("OSRM route failed, falling back to straight line:", err);
        usedFallback = true;
        routeLine = [[originPoint.lat, originPoint.lng], [destinationPoint.lat, destinationPoint.lng]];
      }
    }

    if (usedFallback) {
      notices.push("路線伺服器（OSRM 示範伺服器）暫時無法使用，以下改以起點與終點之間的直線距離篩選，結果可能較不精確。");
    }

    const selection = sameSpot
      ? selectNearEndpointsOnly(originPoint)
      : selectAlongRoute(routeLine);

    renderMap(originPoint, destinationPoint, routeLine, selection, sameSpot);
    renderResults(selection, sameSpot);

    if (selection.length === 0) {
      notices.push("此路線附近暫無已收錄的特色農會資料（目前資料庫為精選的研究子集，尚未覆蓋全台所有農會）。");
    }

    if (notices.length > 0) {
      showBanner("info", notices.join(" "));
    }
  } catch (err) {
    console.error(err);
    showBanner("error", "無法連線，請檢查網路連線後再試一次。");
  } finally {
    setLoading(false);
  }
}

function normalizePlace(text) {
  return text.trim().toLowerCase();
}

async function geocodePlace(text) {
  const url = `${NOMINATIM_URL}?q=${encodeURIComponent(text)}&format=json&countrycodes=tw&limit=1&addressdetails=1`;
  const res = await fetch(url, {
    headers: { "Accept-Language": "zh-TW" },
  });
  if (!res.ok) throw new Error("Nominatim request failed: " + res.status);
  const data = await res.json();
  if (!data || data.length === 0) return null;
  const match = data[0];
  return {
    lat: parseFloat(match.lat),
    lng: parseFloat(match.lon),
    displayName: match.display_name,
    importance: typeof match.importance === "number" ? match.importance : null,
    // 直轄市（台北/新北/桃園/台中/台南/高雄）在 Nominatim 裡是 address.city；
    // 一般縣是 address.county。兩者都沒有就當作查不到縣市層級資訊。
    resolvedCounty: (match.address && (match.address.city || match.address.county)) || null,
  };
}

function normalizeTaiChar(text) {
  return text.replace(/臺/g, "台");
}

// 在使用者輸入的文字裡找出「有沒有提到台灣的縣市名稱」，用來跟 Nominatim
// 實際配對到的縣市比對，抓出像「台南左營」（左營其實屬於高雄市）這種
// 縣市講錯的輸入。找不到就回傳 null（代表輸入裡沒有明確提到縣市，不比對）。
function findMentionedCounty(text) {
  const normalized = normalizeTaiChar(text);
  for (const county of TAIWAN_COUNTIES) {
    const shortName = county.replace(/[市縣]$/, "");
    if (normalized.includes(county) || normalized.includes(shortName)) return county;
  }
  return null;
}

// 回傳 null 代表沒有偵測到問題；否則回傳要顯示給使用者的錯誤訊息。
function checkCountyMismatch(inputText, geocoded) {
  const mentioned = findMentionedCounty(inputText);
  if (!mentioned || !geocoded.resolvedCounty) return null;
  const resolvedShort = normalizeTaiChar(geocoded.resolvedCounty).replace(/[市縣]$/, "");
  const mentionedShort = normalizeTaiChar(mentioned).replace(/[市縣]$/, "");
  if (resolvedShort === mentionedShort) return null;
  return `您輸入的「${inputText}」裡提到「${mentioned}」，但系統查到的地點實際位於「${geocoded.resolvedCounty}」，兩者不一致，地名可能有誤（例如：弄錯了行政區所屬的縣市）。請確認後再試一次。`;
}

async function fetchRoute(origin, destination) {
  const url = `${OSRM_URL}/${origin.lng},${origin.lat};${destination.lng},${destination.lat}?overview=full&geometries=geojson`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
  if (!res.ok) throw new Error("OSRM request failed: " + res.status);
  const data = await res.json();
  if (!data.routes || data.routes.length === 0) throw new Error("OSRM returned no route");
  // GeoJSON coords are [lng, lat]; Leaflet wants [lat, lng]
  return data.routes[0].geometry.coordinates.map(([lng, lat]) => [lat, lng]);
}

function selectAlongRoute(routeLatLngs) {
  const lineCoords = routeLatLngs.map(([lat, lng]) => [lng, lat]); // turf wants [lng, lat]
  const routeLine = turf.lineString(lineCoords);

  const withDistance = state.dataset.map((entry) => {
    const pt = turf.point([entry.lng, entry.lat]);
    const distanceKm = turf.pointToLineDistance(pt, routeLine, { units: "kilometers" });
    return { entry, distanceKm, reason: "route" };
  });

  // 依序嘗試 15km → 30km → 50km：採用「第一個找得到結果的範圍」，
  // 而不是「不斷放寬直到湊滿 5 筆」。這樣才不會為了湊數，把離路線
  // 很遠、其實不相關的農會也拉進來（例如短程路線硬是放寬到 50km，
  // 結果拉到完全不同縣市的農會）。
  for (const bufferKm of BUFFER_STEPS_KM) {
    const within = withDistance
      .filter((d) => d.distanceKm <= bufferKm)
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, MAX_RESULTS);
    if (within.length > 0) return finalizeSelection(within);
  }

  // 50km 內完全沒有符合的農會：改用離兩端點最近的農會補滿
  const start = routeLatLngs[0];
  const end = routeLatLngs[routeLatLngs.length - 1];
  const startPt = turf.point([start[1], start[0]]);
  const endPt = turf.point([end[1], end[0]]);

  const byEndpoint = state.dataset
    .map((entry) => {
      const pt = turf.point([entry.lng, entry.lat]);
      const dStart = turf.distance(pt, startPt, { units: "kilometers" });
      const dEnd = turf.distance(pt, endPt, { units: "kilometers" });
      const distanceKm = Math.min(dStart, dEnd);
      return { entry, distanceKm, reason: "endpoint" };
    })
    .filter((d) => d.distanceKm <= ENDPOINT_FALLBACK_KM)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, MAX_RESULTS);

  return finalizeSelection(byEndpoint);
}

function selectNearEndpointsOnly(point) {
  const pt = turf.point([point.lng, point.lat]);
  const byDistance = state.dataset
    .map((entry) => {
      const entryPt = turf.point([entry.lng, entry.lat]);
      const distanceKm = turf.distance(pt, entryPt, { units: "kilometers" });
      return { entry, distanceKm, reason: "endpoint" };
    })
    .filter((d) => d.distanceKm <= ENDPOINT_FALLBACK_KM)
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .slice(0, MAX_RESULTS);
  return finalizeSelection(byDistance);
}

function finalizeSelection(items) {
  return items.map(({ entry, distanceKm, reason }) => ({ ...entry, distanceKm, reason }));
}

function renderMap(originPoint, destinationPoint, routeLine, selection, sameSpot) {
  state.routeLayer.clearLayers();
  state.markersLayer.clearLayers();

  const originMarker = L.marker([originPoint.lat, originPoint.lng]).bindPopup("起點：" + (el.origin.value.trim()));
  state.markersLayer.addLayer(originMarker);

  const bounds = [[originPoint.lat, originPoint.lng]];

  if (!sameSpot) {
    const destMarker = L.marker([destinationPoint.lat, destinationPoint.lng]).bindPopup("終點：" + (el.destination.value.trim()));
    state.markersLayer.addLayer(destMarker);
    bounds.push([destinationPoint.lat, destinationPoint.lng]);

    if (routeLine) {
      const polyline = L.polyline(routeLine, { color: "#2f6d3c", weight: 4, opacity: 0.8 });
      state.routeLayer.addLayer(polyline);
    }
  }

  selection.forEach((item) => {
    const marker = L.circleMarker([item.lat, item.lng], {
      radius: 8,
      color: "#b8860b",
      fillColor: "#f0c419",
      fillOpacity: 0.9,
      weight: 2,
    }).bindPopup(`<strong>${escapeHtml(item.name)}</strong><br>${escapeHtml(item.address)}`);
    state.markersLayer.addLayer(marker);
    bounds.push([item.lat, item.lng]);
  });

  if (bounds.length > 1) {
    state.map.fitBounds(bounds, { padding: [30, 30] });
  } else {
    state.map.setView(bounds[0], 11);
  }
}

function renderResults(selection, sameSpot) {
  clearResults();

  if (selection.length === 0) {
    const div = document.createElement("div");
    div.className = "no-data-state";
    div.textContent = "此路線附近暫無已收錄的特色農會資料。";
    el.resultsList.appendChild(div);
    return;
  }

  selection.forEach((item) => {
    el.resultsList.appendChild(buildResultCard(item, sameSpot));
  });
}

function buildResultCard(item, sameSpot) {
  const card = document.createElement("div");
  card.className = "result-card";

  const title = document.createElement("h3");
  title.textContent = item.name;
  card.appendChild(title);

  const address = document.createElement("p");
  address.className = "address";
  address.textContent = item.address;
  card.appendChild(address);

  const description = document.createElement("p");
  description.className = "description";
  description.textContent = item.description;
  card.appendChild(description);

  if (item.feature_tags && item.feature_tags.length > 0) {
    const tagsWrap = document.createElement("div");
    tagsWrap.className = "feature-tags";
    item.feature_tags.forEach((tag) => {
      const span = document.createElement("span");
      span.className = "feature-tag";
      span.textContent = tag;
      tagsWrap.appendChild(span);
    });
    card.appendChild(tagsWrap);
  }

  const why = document.createElement("p");
  why.className = "why-recommended";
  const distanceLabel = item.distanceKm !== undefined ? `約 ${item.distanceKm.toFixed(1)} 公里` : "";
  why.textContent = item.reason === "route"
    ? `推薦原因：距離路線 ${distanceLabel}`
    : sameSpot
      ? `推薦原因：距離該地點 ${distanceLabel}`
      : `推薦原因：鄰近起點或終點（${distanceLabel}）`;
  card.appendChild(why);

  if (item.sources && item.sources.length > 0) {
    const sourcesEl = document.createElement("p");
    sourcesEl.className = "sources";
    sourcesEl.textContent = "資料來源：";
    item.sources.forEach((src, i) => {
      const a = document.createElement("a");
      a.href = src;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = `[${i + 1}]`;
      sourcesEl.appendChild(a);
      sourcesEl.appendChild(document.createTextNode(" "));
    });
    card.appendChild(sourcesEl);
  }

  const disclaimer = document.createElement("span");
  disclaimer.className = "status-disclaimer";
  const precisionNote = item.geo_precision === "town_centroid"
    ? "；地圖座標為鄉鎮中心點，非確切門牌位置"
    : "";
  disclaimer.textContent = `⚠ 營業狀態未即時查核，資料更新於 ${item.last_checked || "未知日期"}${precisionNote}`;
  card.appendChild(disclaimer);

  return card;
}

function clearResults() {
  el.resultsList.innerHTML = "";
}

function showBanner(type, message) {
  el.banner.hidden = false;
  el.banner.className = "status-banner " + type;
  el.banner.textContent = message;
}

function hideBanner() {
  el.banner.hidden = true;
  el.banner.textContent = "";
}

function setLoading(isLoading) {
  el.submitBtn.disabled = isLoading;
  el.submitBtn.textContent = isLoading ? "搜尋中…" : "搜尋沿線特色農會";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
