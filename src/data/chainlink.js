import { ethers } from "ethers";
import { CONFIG } from "../config.js";

const AGGREGATOR_ABI = [
  "function latestRoundData() view returns (uint80 roundId,int256 answer,uint256 startedAt,uint256 updatedAt,uint80 answeredInRound)",
  "function decimals() view returns (uint8)"
];

const iface = new ethers.Interface(AGGREGATOR_ABI);

let preferredRpcUrl = null;

let cachedDecimals = null;
let cachedResult = { price: null, updatedAt: null, source: "chainlink" };
let cachedFetchedAtMs = 0;
const MIN_FETCH_INTERVAL_MS = 2_000;
const RPC_TIMEOUT_MS = 1_500;

function getRpcCandidates() {
  const fromList = Array.isArray(CONFIG.chainlink.polygonRpcUrls) ? CONFIG.chainlink.polygonRpcUrls : [];
  const single = CONFIG.chainlink.polygonRpcUrl ? [CONFIG.chainlink.polygonRpcUrl] : [];
  const defaults = [
    "https://polygon-rpc.com",
    "https://rpc.ankr.com/polygon",
    "https://polygon.llamarpc.com"
  ];

  const all = [...fromList, ...single, ...defaults].map((s) => String(s).trim()).filter(Boolean);
  return Array.from(new Set(all));
}

function getOrderedRpcs() {
  const rpcs = getRpcCandidates();
  const pref = preferredRpcUrl;
  if (pref && rpcs.includes(pref)) {
    return [pref, ...rpcs.filter((x) => x !== pref)];
  }
  return rpcs;
}

async function jsonRpcRequest(rpcUrl, method, params) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);

  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal
    });

    if (!res.ok) {
      console.log(`[DEBUG] RPC HTTP error: ${rpcUrl} - status ${res.status}`);
      throw new Error(`rpc_http_${res.status}`);
    }

    const data = await res.json();
    if (data.error) {
      console.log(`[DEBUG] RPC error: ${rpcUrl} - code ${data.error.code}`);
      throw new Error(`rpc_error_${data.error.code}`);
    }
    return data.result;
  } catch (err) {
    if (err.name === 'AbortError') {
      console.log(`[DEBUG] RPC timeout: ${rpcUrl}`);
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}

async function ethCall(rpcUrl, to, data) {
  return await jsonRpcRequest(rpcUrl, "eth_call", [{ to, data }, "latest"]);
}

async function fetchDecimals(rpcUrl, aggregator) {
  const data = iface.encodeFunctionData("decimals", []);
  const result = await ethCall(rpcUrl, aggregator, data);
  const [dec] = iface.decodeFunctionResult("decimals", result);
  return Number(dec);
}

async function fetchLatestRoundData(rpcUrl, aggregator) {
  const data = iface.encodeFunctionData("latestRoundData", []);
  const result = await ethCall(rpcUrl, aggregator, data);
  const decoded = iface.decodeFunctionResult("latestRoundData", result);
  return {
    answer: decoded[1],
    updatedAt: decoded[3]
  };
}

export async function fetchChainlinkBtcUsd() {
  if ((!CONFIG.chainlink.polygonRpcUrl && (!CONFIG.chainlink.polygonRpcUrls || CONFIG.chainlink.polygonRpcUrls.length === 0)) || !CONFIG.chainlink.btcUsdAggregator) {
    return { price: null, updatedAt: null, source: "missing_config" };
  }

  const now = Date.now();
  if (cachedFetchedAtMs && now - cachedFetchedAtMs < MIN_FETCH_INTERVAL_MS) {
    return cachedResult;
  }

  const rpcs = getOrderedRpcs();
  if (rpcs.length === 0) return { price: null, updatedAt: null, source: "missing_config" };

  const aggregator = CONFIG.chainlink.btcUsdAggregator;

  console.log(`[DEBUG] Chainlink fetch - trying ${rpcs.length} RPCs`);
  
  for (const rpc of rpcs) {
    preferredRpcUrl = rpc;
    try {
      if (cachedDecimals === null) {
        cachedDecimals = await fetchDecimals(rpc, aggregator);
        console.log(`[DEBUG] Decimals from ${rpc}: ${cachedDecimals}`);
      }

      const round = await fetchLatestRoundData(rpc, aggregator);
      const answer = Number(round.answer);
      const scale = 10 ** Number(cachedDecimals);
      const price = answer / scale;

      cachedResult = {
        price,
        updatedAt: Number(round.updatedAt) * 1000,
        source: "chainlink"
      };
      cachedFetchedAtMs = now;
      preferredRpcUrl = rpc;
      console.log(`[DEBUG] Chainlink price from ${rpc}: $${price.toFixed(2)}, updatedAt: ${cachedResult.updatedAt}`);
      return cachedResult;
    } catch (err) {
      console.log(`[DEBUG] Failed to fetch from ${rpc}: ${err?.message || String(err)}`);
      cachedDecimals = null;
      continue;
    }
  }
  
  console.log(`[DEBUG] All Chainlink RPCs failed, returning cached/stale result`);

  return cachedResult;
}
