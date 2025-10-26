// Policy Reference: Kleros ATQ Registry Guidelines Version 2.3.0
import fetch from "node-fetch";
import { ContractTag, ITagService } from "atq-types";

// Curve Finance Liquidity Pools on supported chains using Messari subgraphs
// Messari Curve subgraphs: https://thegraph.com/explorer?search=messari%20curve
const SUBGRAPH_URLS: Record<string, string> = {
  // "1": "https://gateway.thegraph.com/api/[api-key]/deployments/id/PLACEHOLDER_ETHEREUM_MAINNET", // TODO: Find deployment ID
  "10": "https://gateway.thegraph.com/api/[api-key]/deployments/id/QmUgFP7uFECbjeT1ckrk65n76FrUNqQZ5LxBY6Nb1CqiGn",
  "42161": "https://gateway.thegraph.com/api/[api-key]/deployments/id/QmRkp5iisPLn14S7eZcE69AhWUntS7uFYLEkUw1TzqeuMi",
  // "137": "https://gateway.thegraph.com/api/[api-key]/deployments/id/PLACEHOLDER_POLYGON", // TODO: Find deployment ID
  "100": "https://gateway.thegraph.com/api/[api-key]/deployments/id/QmYUy7ktXCgxYVzks5H8awYgxifryrhuCQCDfFcjEk7Nhk",
  "43114": "https://gateway.thegraph.com/api/[api-key]/deployments/id/QmZyoRwhXKY2o9Yxqur5hNufKPPSwhZANtf4QQaiqC7Qms",
  // "8453": "https://gateway.thegraph.com/api/[api-key]/deployments/id/PLACEHOLDER_BASE", // Messari subgraph may not exist
  // "250": "https://gateway.thegraph.com/api/[api-key]/deployments/id/PLACEHOLDER_FANTOM", // Messari subgraph may not exist
};

// ---------- Types ----------
interface LiquidityPool {
  id: string;                    // pool contract address
  name: string;                  // pool name
  symbol?: string | null;        // pool symbol/ticker
  inputTokens?: Array<{          // tokens in the pool
    id: string;
    symbol: string;
    name: string;
  }> | null;
  outputToken?: {                // LP token
    id: string;
    symbol: string;
    name: string;
  } | null;
}

interface GraphQLData {
  liquidityPools: LiquidityPool[];
}

interface GraphQLResponse {
  data?: GraphQLData;
  errors?: { message: string }[];
}

const headers: Record<string, string> = {
  "Content-Type": "application/json",
  Accept: "application/json",
};

// ---------- Block pinning ----------
const GET_META_BLOCK_QUERY = `
  query { _meta { block { number } } }
`;

async function fetchIndexedBlockNumber(subgraphUrl: string): Promise<number> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const resp = await fetch(subgraphUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: GET_META_BLOCK_QUERY }),
      signal: controller.signal,
    } as any);
    if (!resp.ok) throw new Error(`HTTP error (meta): ${resp.status}`);
    const json: any = await resp.json();
    const blockNumber = json?.data?._meta?.block?.number;
    if (typeof blockNumber !== "number") {
      throw new Error("Failed to read _meta.block.number from subgraph response");
    }
    return blockNumber;
  } catch (e: any) {
    if (e?.name === "AbortError") {
      throw new Error("Request timed out while querying _meta for block number.");
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}

// ---------- Pools query ----------
// Policy note: Using 'id' field with id_gt for cursor-based pagination as a unique fallback
// since Messari subgraphs may not expose a single-field unique+sequential cursor.
const GET_POOLS_QUERY = `
  query GetPools($lastId: ID, $block: Int!) {
    liquidityPools(
      first: 1000
      orderBy: id
      orderDirection: asc
      where: { id_gt: $lastId }
      block: { number: $block }
    ) {
      id
      name
      symbol
      inputTokens {
        id
        symbol
        name
      }
      outputToken {
        id
        symbol
        name
      }
    }
  }
`;

async function fetchPools(
  subgraphUrl: string,
  lastId: string,
  blockNumber: number
): Promise<LiquidityPool[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  let response: any;
  try {
    response = await fetch(subgraphUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: GET_POOLS_QUERY,
        variables: { lastId, block: blockNumber },
      }),
      signal: controller.signal,
    } as any);
  } catch (e: any) {
    if (e?.name === "AbortError") {
      throw new Error("Request timed out while querying the pools subgraph.");
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) throw new Error(`HTTP error (pools): ${response.status}`);

  const result = (await response.json()) as GraphQLResponse;
  if (result.errors) {
    result.errors.forEach((error) =>
      console.error(`GraphQL error (pools): ${error.message}`)
    );
    throw new Error("GraphQL error from pools subgraph.");
  }
  return result.data?.liquidityPools ?? [];
}

// ---------- Transform to Kleros-friendly tags ----------
function truncateString(text: string, maxLength: number): string {
  return text.length > maxLength
    ? text.substring(0, maxLength - 3) + "..."
    : text;
}

function transformPoolsToTags(
  chainId: string,
  pools: LiquidityPool[]
): ContractTag[] {
  const tags: ContractTag[] = [];
  const seen = new Set<string>();

  for (const pool of pools) {
    // Tag the LP token (outputToken), not the pool contract itself
    const lpToken = pool.outputToken;
    if (!lpToken?.id || seen.has(lpToken.id)) continue;
    seen.add(lpToken.id);

    const lpSymbol = lpToken.symbol?.trim() ?? "";
    const lpName = lpToken.name?.trim() ?? "";

    // Skip if symbol is missing or invalid
    if (!lpSymbol || lpSymbol === "") continue;

    // Match reference format: "${symbol} Pool" with 45 char max
    const maxLen = 45;
    const publicNameTag = truncateString(`${lpSymbol} Pool`, maxLen);

    // Match reference format: "Curve's ${symbol} (${name}) pool contract."
    const publicNote = `Curve's ${lpSymbol} (${lpName}) pool contract.`;

    tags.push({
      "Contract Address": `eip155:${chainId}:${lpToken.id}`,
      "Public Name Tag": publicNameTag,
      "Project Name": "Curve",
      "UI/Website Link": "https://www.curve.finance/",
      "Public Note": publicNote,
    });
  }
  return tags;
}

// ---------- Main service ----------
class TagService implements ITagService {
  returnTags = async (chainId: string, apiKey: string): Promise<ContractTag[]> => {
    const originalChainId = chainId;
    const trimmedChainId = (chainId ?? "").trim();

    // Enforce decimal string format only
    if (!/^\d+$/.test(trimmedChainId)) {
      throw new Error(
        `Unsupported Chain ID: ${originalChainId}. Only 10 (Optimism), 42161 (Arbitrum), 100 (Gnosis), and 43114 (Avalanche) are currently supported in this module.`
      );
    }

    const chainIdNum = Number(trimmedChainId);
    const supportedChains = [10, 42161, 100, 43114];

    if (!Number.isInteger(chainIdNum) || !supportedChains.includes(chainIdNum)) {
      throw new Error(
        `Unsupported Chain ID: ${originalChainId}. Only 10 (Optimism), 42161 (Arbitrum), 100 (Gnosis), and 43114 (Avalanche) are currently supported in this module.`
      );
    }

    if (!apiKey || apiKey.trim().length === 0) {
      throw new Error("Missing API key. A The Graph gateway API key is required.");
    }

    const chainKey = String(chainIdNum);
    const subgraphUrl = SUBGRAPH_URLS[chainKey]?.replace(
      "[api-key]",
      encodeURIComponent(apiKey)
    );

    if (!subgraphUrl || subgraphUrl.includes("PLACEHOLDER")) {
      throw new Error(
        `Subgraph URL not configured for Chain ID: ${originalChainId}. Please provide the official Messari Curve subgraph URL.`
      );
    }

    // Pin to a consistent snapshot
    const blockNumber = await fetchIndexedBlockNumber(subgraphUrl);

    // Page pools with id_gt cursor
    let lastId = "0x0000000000000000000000000000000000000000";
    let prevLastId = "";
    const allPools: LiquidityPool[] = [];
    let isMore = true;

    while (isMore) {
      const page = await fetchPools(subgraphUrl, lastId, blockNumber);
      allPools.push(...page);

      isMore = page.length === 1000;
      if (isMore) {
        const nextLastId = page[page.length - 1].id;
        if (!nextLastId || nextLastId === lastId || nextLastId === prevLastId) {
          throw new Error(
            "Pagination cursor (pools) did not advance; aborting."
          );
        }
        prevLastId = lastId;
        lastId = nextLastId;
      }
    }

    // Build tags
    return transformPoolsToTags(String(chainIdNum), allPools);
  };
}

const tagService = new TagService();
export const returnTags = tagService.returnTags;
