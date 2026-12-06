#!/usr/bin/env node
// 一次性資料整理工具。不會被 App 執行時呼叫。
//
// 用法：
//   node tools/geocode_dataset.js
//
// 讀取 tools/raw_farmer_directory.json（人工整理好的農會清單，欄位需符合
// data/farmer_associations.json 的格式，但 lat/lng 可以留空或省略），
// 對每一筆缺少 lat/lng 的項目呼叫 Nominatim 做地理編碼（1 req/sec 限速、
// 自訂 User-Agent，符合 Nominatim 使用政策），然後把結果寫到
// data/farmer_associations.json。已經有 lat/lng 的項目不會重新查詢，
// 方便之後增量新增農會時重複執行。
//
// 需要 Node.js 18+（內建 fetch）。

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const INPUT_PATH = path.join(ROOT, "tools", "raw_farmer_directory.json");
const OUTPUT_PATH = path.join(ROOT, "data", "farmer_associations.json");
const USER_AGENT = "mymap-farmer-associations-geocoder/1.0 (local one-time dev tool)";

async function geocode(address) {
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(address)}&format=json&countrycodes=tw&limit=1`;
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status} for "${address}"`);
  const data = await res.json();
  if (!data || data.length === 0) return null;
  return { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!fs.existsSync(INPUT_PATH)) {
    console.error(`找不到輸入檔：${INPUT_PATH}`);
    process.exit(1);
  }

  const raw = JSON.parse(fs.readFileSync(INPUT_PATH, "utf8"));
  const output = [];
  let geocodedCount = 0;
  let failedCount = 0;

  for (const entry of raw) {
    if (typeof entry.lat === "number" && typeof entry.lng === "number") {
      output.push(entry);
      continue;
    }

    console.log(`查詢座標：${entry.name} — ${entry.address}`);
    try {
      const coords = await geocode(entry.address);
      if (!coords) {
        console.warn(`  找不到座標，略過：${entry.name}`);
        failedCount += 1;
        continue;
      }
      output.push({ ...entry, lat: coords.lat, lng: coords.lng });
      geocodedCount += 1;
    } catch (err) {
      console.error(`  查詢失敗：${entry.name} — ${err.message}`);
      failedCount += 1;
    }

    await sleep(1000); // Nominatim 使用政策：請求間至少間隔 1 秒
  }

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2) + "\n", "utf8");
  console.log(`完成。新增地理編碼 ${geocodedCount} 筆，失敗/略過 ${failedCount} 筆，輸出共 ${output.length} 筆至 ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
