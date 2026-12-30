// Vercel Serverless Function: /api/bus
// 환경변수 BUSAN_BIMS_KEY 에 공공데이터포털 인증키(일반 인증키)를 설정하세요.
// 인증키는 서버에서만 사용되며 HTML/브라우저에 절대 노출되지 않습니다.

const BASE_URL = "https://apis.data.go.kr/6260000/BusanBIMS";
const CACHE_TTL_MS = 20_000;
const LINE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const AVG_SEC_PER_STOP = 95; // 평균 정류장 간 소요시간 추정치(초)

let cachedLineId = null;
let cachedLineAt = 0;
let cachedPayload = null;
let cachedPayloadAt = 0;

function getServiceKeyParam(rawKey) {
  const key = (rawKey || "").trim();
  // 이미 URL 인코딩(%2B, %2F, %3D 등)된 키면 그대로 사용, 디코딩된 키면 encodeURIComponent 적용
  return /%[0-9A-Fa-f]{2}/.test(key) ? key : encodeURIComponent(key);
}

function xmlDecode(str) {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseXmlItems(xml) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRegex.exec(xml)) !== null) {
    const block = m[1];
    const obj = {};
    const tagRegex = /<([a-zA-Z0-9_]+)>([\s\S]*?)<\/\1>/g;
    let t;
    while ((t = tagRegex.exec(block)) !== null) {
      obj[t[1]] = xmlDecode(t[2].trim());
    }
    items.push(obj);
  }
  return items;
}

function parseXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = xml.match(re);
  return m ? xmlDecode(m[1].trim()) : "";
}

function getKstParts() {
  const now = new Date();
  const kstMs = now.getTime() + 9 * 60 * 60 * 1000;
  const kst = new Date(kstMs);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    ts: now.getTime() / 1000,
    time: `${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}:${pad(kst.getUTCSeconds())}`,
    date: `${kst.getUTCFullYear()}-${pad(kst.getUTCMonth() + 1)}-${pad(kst.getUTCDate())}`,
    hour: kst.getUTCHours(),
  };
}

async function fetchBims(endpoint, params, keyParam) {
  const qs = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  const url = `${BASE_URL}/${endpoint}?serviceKey=${keyParam}${qs ? "&" + qs : ""}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`bims_http_${res.status}`);
    }
    const resultCode = parseXmlTag(text, "resultCode");
    if (resultCode && resultCode !== "00") {
      throw new Error(`bims_code_${resultCode}`);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveNamgu5LineId(keyParam) {
  if (cachedLineId && Date.now() - cachedLineAt < LINE_CACHE_TTL_MS) {
    return cachedLineId;
  }
  const xml = await fetchBims("busInfo", { lineno: "남구5" }, keyParam);
  const items = parseXmlItems(xml);
  const match =
    items.find((it) => (it.buslinenum || "").replace(/\s+/g, "") === "남구5") ||
    items.find((it) => (it.buslinenum || "").includes("남구5")) ||
    items[0];
  const lineId = match && (match.lineid || match.lineId);
  if (!lineId) {
    throw new Error("line_not_found");
  }
  cachedLineId = lineId;
  cachedLineAt = Date.now();
  return lineId;
}

function findStopIdx(stops, predicate, fallbackIdx) {
  const hit = stops.find(predicate);
  return hit ? hit.idx : fallbackIdx;
}

function buildArrivalsForTarget(stops, buses, targetIdx, totalStops) {
  const arrivals = buses.map((b) => {
    let stopsAway = targetIdx - b.idx;
    if (stopsAway < 0) stopsAway += totalStops;
    return {
      seconds: Math.max(20, stopsAway * AVG_SEC_PER_STOP),
      stops_away: stopsAway,
      bus_pos_idx: b.idx,
      bus_pos_name: b.name,
      carno: b.carno || "",
      lowplate: b.lowplate === "1",
      estimated: true,
    };
  });
  arrivals.sort((a, b) => a.stops_away - b.stops_away);
  return arrivals.slice(0, 3);
}

module.exports = async function handler(req, res) {
  // Vercel Edge Cache: 20초 동안 여러 사용자가 동시에 열어도 공공데이터포털은 1번만 호출됩니다.
  res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=10");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  const rawKey = process.env.BUSAN_BIMS_KEY;
  if (!rawKey) {
    return res.status(500).json({
      ok_any: false,
      error: "missing_env_BUSAN_BIMS_KEY",
      message: "Vercel 환경변수 BUSAN_BIMS_KEY가 설정되지 않았습니다.",
    });
  }

  const force = req.query && (req.query.force === "1" || req.query.force === "true");
  if (!force && cachedPayload && Date.now() - cachedPayloadAt < CACHE_TTL_MS) {
    return res.status(200).json({ ...cachedPayload, cached: true, stale: false });
  }

  const keyParam = getServiceKeyParam(rawKey);
  const kst = getKstParts();

  try {
    const lineId = await resolveNamgu5LineId(keyParam);
    const routeXml = await fetchBims("busInfoByRouteId", { lineid: lineId }, keyParam);
    const rawStops = parseXmlItems(routeXml);

    if (!rawStops.length) {
      throw new Error("empty_route_stops");
    }

    // 순번 기준 정렬
    rawStops.sort((a, b) => Number(a.bstopidx || 0) - Number(b.bstopidx || 0));
    const stops = rawStops.map((it, i) => ({
      idx: i,
      bstopidx: Number(it.bstopidx || i + 1),
      name: (it.bstopnm || "").trim(),
      nodeid: (it.nodeid || "").trim(),
      arsno: (it.arsno || "").trim(),
      carno: (it.carno || "").trim(),
      lowplate: (it.lowplate || "").trim(),
    }));

    // 현재 노선 위에 있는 운행 버스들 추출
    const activeBuses = stops.filter((s) => s.carno && s.carno !== "-");

    // 1번 카드 기준 정류장: 남구종합사회복지관(회차 후 지게골역 방면 출발) 또는 첫 남구종합사회복지관
    const originIdx = findStopIdx(
      stops,
      (s) => s.name.includes("남구종합사회복지관") && s.idx >= 10,
      findStopIdx(stops, (s) => s.name.includes("남구종합사회복지관"), 0)
    );

    // 2번 카드 기준 정류장: 지게골역 (복귀·남구종합사회복지관 방면)
    const jigeMatches = stops.filter((s) => s.name.includes("지게골역"));
    const jigeReturnIdx = jigeMatches.length
      ? jigeMatches[jigeMatches.length - 1].idx
      : Math.min(46, stops.length - 1);

    const card1Arrivals = buildArrivalsForTarget(stops, activeBuses, originIdx, stops.length);
    const card2Arrivals = buildArrivalsForTarget(stops, activeBuses, jigeReturnIdx, stops.length);

    // 가능하면 지게골역 정류소 실제 도착예정시간(min1/min2)으로 보정
    const jigeStop = stops[jigeReturnIdx];
    if (jigeStop && jigeStop.nodeid) {
      try {
        const arrXml = await fetchBims(
          "stopArrByBstopid",
          { bstopid: jigeStop.nodeid },
          keyParam
        );
        const arrItems = parseXmlItems(arrXml);
        const namgu5 = arrItems.find(
          (it) =>
            (it.lineid || "") === lineId ||
            (it.lineno || "").replace(/\s+/g, "") === "남구5"
        );
        if (namgu5) {
          const min1 = Number(namgu5.min1);
          const st1 = Number(namgu5.station1);
          if (card2Arrivals[0] && Number.isFinite(min1) && min1 >= 0) {
            card2Arrivals[0].seconds = min1 === 0 ? 30 : min1 * 60;
            if (Number.isFinite(st1) && st1 >= 0) card2Arrivals[0].stops_away = st1;
            card2Arrivals[0].estimated = false;
          }
          const min2 = Number(namgu5.min2);
          const st2 = Number(namgu5.station2);
          if (card2Arrivals[1] && Number.isFinite(min2) && min2 >= 0) {
            card2Arrivals[1].seconds = min2 === 0 ? 30 : min2 * 60;
            if (Number.isFinite(st2) && st2 >= 0) card2Arrivals[1].stops_away = st2;
            card2Arrivals[1].estimated = false;
          }
        }
      } catch {
        // 도착예정시간 보조 호출 실패 시 노선 위치 기반 추정치 유지
      }
    }

    const okAny = activeBuses.length > 0;
    const payload = {
      ok_any: okAny,
      fetched_at_ts: kst.ts,
      fetched_at_kst: kst.time,
      date_kst: kst.date,
      source: "부산광역시 부산버스정보시스템(BusanBIMS)",
      total_stops: stops.length,
      active_bus_count: activeBuses.length,
      cards: [
        {
          id: stops[originIdx]?.nodeid || "origin",
          key: "origin_to_jigegol",
          matched_stop: stops[originIdx]?.name || "남구종합사회복지관",
          target_idx: originIdx,
          availability: okAny ? "available" : "missing",
          arrivals: card1Arrivals,
        },
        {
          id: jigeStop?.nodeid || "BSB179810204",
          key: "jigegol_to_origin",
          matched_stop: jigeStop?.name || "지게골역",
          target_idx: jigeReturnIdx,
          availability: okAny ? "available" : "missing",
          arrivals: card2Arrivals,
        },
      ],
    };

    if (okAny) {
      cachedPayload = payload;
      cachedPayloadAt = Date.now();
    }

    return res.status(200).json({ ...payload, cached: false, stale: false });
  } catch (err) {
    if (cachedPayload) {
      return res.status(200).json({ ...cachedPayload, cached: true, stale: true });
    }
    return res.status(200).json({
      ok_any: false,
      fetched_at_ts: kst.ts,
      fetched_at_kst: kst.time,
      date_kst: kst.date,
      error: String(err && err.message ? err.message : "unknown_error"),
      source: "부산광역시 부산버스정보시스템(BusanBIMS)",
      cards: [
        { id: "origin", key: "origin_to_jigegol", availability: "missing", arrivals: [] },
        { id: "BSB179810204", key: "jigegol_to_origin", availability: "missing", arrivals: [] },
      ],
    });
  }
}
