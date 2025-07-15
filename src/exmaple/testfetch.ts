import { createPublicClient, http, Address } from 'viem';
import { unichain } from 'viem/chains';
import request from 'graphql-request';

// Constants
const POSITION_MANAGER_ADDRESS = '0x4529a01c7a0410167c5740c487a8de60232617bf';
const UNICHAIN_SUBGRAPH_URL =
  'https://gateway.thegraph.com/api/subgraphs/id/EoCvJ5tyMLMJcTnLQwWpjAtPdn74PcrZgzfcT5bYxNBH';

// Setup public client
const publicClient = createPublicClient({
  chain: unichain,
  transport: http(),
});

// Interfaces
interface SubgraphPosition {
  id: string;
  tokenId: string;
  owner: string;
}

interface PackedPositionInfo {
  getPoolId(): bigint;
  getTickUpper(): number;
  getTickLower(): number;
  hasSubscriber(): boolean;
}

interface PositionDetails {
  tokenId: bigint;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  poolKey: {
    currency0: Address;
    currency1: Address;
    fee: number;
    tickSpacing: number;
    hooks: Address;
  };
}

// GraphQL Query
const GET_POSITIONS_QUERY = `
  query GetPositions($owner: String!) {
    positions(where: { owner: $owner }) {
      tokenId
      owner
      id
    }
  }
`;

// Contract ABI
const POSITION_MANAGER_ABI = [
  {
    name: 'getPoolAndPositionInfo',
    type: 'function',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [
      {
        name: 'poolKey',
        type: 'tuple',
        components: [
          { name: 'currency0', type: 'address' },
          { name: 'currency1', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'hooks', type: 'address' },
        ],
      },
      { name: 'info', type: 'uint256' },
    ],
  },
  {
    name: 'getPositionLiquidity',
    type: 'function',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: 'liquidity', type: 'uint128' }],
  },
] as const;

// Function to decode packed position data
function decodePositionInfo(value: bigint): PackedPositionInfo {
  return {
    getPoolId: () => value >> 56n,

    getTickUpper: () => {
      const raw = Number((value >> 32n) & 0xffffffn);
      return raw >= 0x800000 ? raw - 0x1000000 : raw;
    },

    getTickLower: () => {
      const raw = Number((value >> 8n) & 0xffffffn);
      return raw >= 0x800000 ? raw - 0x1000000 : raw;
    },

    hasSubscriber: () => (value & 0xffn) !== 0n,
  };
}

// Function to get position IDs from subgraph
async function getPositionIds(owner: Address): Promise<bigint[]> {
  const headers = {
    Authorization: 'Bearer ' + process.env.GRAPH_KEY, // Get your API key from https://thegraph.com/studio/apikeys/
  };

  const response = await request<{ positions: SubgraphPosition[] }>(
    UNICHAIN_SUBGRAPH_URL,
    GET_POSITIONS_QUERY,
    { owner: owner.toLowerCase() },
    headers,
  );

  return response.positions.map((p) => BigInt(p.tokenId));
}

// Function to get position details
async function getPositionDetails(tokenId: bigint): Promise<PositionDetails> {
  // Get pool key and packed position info
  const [poolKey, infoValue] = (await publicClient.readContract({
    address: POSITION_MANAGER_ADDRESS,
    abi: POSITION_MANAGER_ABI,
    functionName: 'getPoolAndPositionInfo',
    args: [tokenId],
  })) as readonly [
    {
      currency0: Address;
      currency1: Address;
      fee: number;
      tickSpacing: number;
      hooks: Address;
    },
    bigint,
  ];

  // Get current liquidity
  const liquidity = (await publicClient.readContract({
    address: POSITION_MANAGER_ADDRESS,
    abi: POSITION_MANAGER_ABI,
    functionName: 'getPositionLiquidity',
    args: [tokenId],
  })) as bigint;

  // Decode packed position info
  const positionInfo = decodePositionInfo(infoValue);

  return {
    tokenId,
    tickLower: positionInfo.getTickLower(),
    tickUpper: positionInfo.getTickUpper(),
    liquidity,
    poolKey,
  };
}

// Main function to fetch user positions
async function fetchUserPositions(userAddress: Address) {
  try {
    // Get position IDs from subgraph
    const tokenIds = await getPositionIds(userAddress);
    console.log(`Found ${tokenIds.length} positions on Unichain`);

    // Fetch details for each position
    for (const tokenId of tokenIds) {
      const details = await getPositionDetails(tokenId);

      console.log(`Position ${tokenId}:`);
      console.log(`  Token0: ${details.poolKey.currency0}`);
      console.log(`  Token1: ${details.poolKey.currency1}`);
      console.log(`  Fee: ${details.poolKey.fee / 10000}%`);
      console.log(`  Tick Range: ${details.tickLower} to ${details.tickUpper}`);
      console.log(`  Liquidity: ${details.liquidity.toString()}`);
      console.log(`  Hooks: ${details.poolKey.hooks}`);
      console.log('---');
    }
  } catch (error) {
    console.error('Error:', error);
  }
}

// Example usage
async function testFetch() {
  const userAddress = '0x6F0487c61e6CF1B6B00759888E37D8df38aCA4f0' as Address;
  await fetchUserPositions(userAddress);
}

// Run main function if this file is executed directly

testFetch().catch(console.error);
