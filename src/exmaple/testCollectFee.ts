import { createPublicClient, http, Address, createWalletClient, keccak256, encodePacked } from 'viem';
import { unichain } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import request from 'graphql-request';
import { Position, V4PositionManager, Pool } from '@uniswap/v4-sdk';
import { BigintIsh, Ether, Percent } from '@uniswap/sdk-core';
import { Token, Currency } from '@uniswap/sdk-core';
import JSBI from 'jsbi';
import { ERC20_ABI, POSITION_MANAGER_ABI, STATE_VIEW_ABI } from '../abis';

export const CONTRACTS = {
  POSITION_MANAGER: '0x4529a01c7a0410167c5740c487a8de60232617bf',
  STATE_VIEW: '0x86e8631a016f9068c3f085faf484ee3f5fdee8f2',
  POOL_MANAGER: '0x1f98400000000000000000000000000000000004',
} as const;

const UNICHAIN_SUBGRAPH_URL =
  'https://gateway.thegraph.com/api/subgraphs/id/EoCvJ5tyMLMJcTnLQwWpjAtPdn74PcrZgzfcT5bYxNBH';

// Initialize public and wallet clients
const publicClient = createPublicClient({
  chain: unichain,
  transport: http(),
});

const walletClient = createWalletClient({
  chain: unichain,
  transport: http(),
});

export function getWalletAccount() {
  const privateKey = process.env.PRIVATE_KEY;
  if (!privateKey) {
    throw new Error('Private key is required. Set PRIVATE_KEY environment variable.');
  }
  return privateKeyToAccount(privateKey as `0x${string}`);
}

// Data structures for position details and fee information
interface PositionDetails {
  tokenId: bigint;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  poolId: `0x${string}`;
  poolKey: {
    currency0: Address;
    currency1: Address;
    fee: number;
    tickSpacing: number;
    hooks: Address;
  };
}

interface StoredPositionInfo {
  liquidity: bigint;
  feeGrowthInside0Last: bigint;
  feeGrowthInside1Last: bigint;
}

interface CurrentFeeGrowth {
  feeGrowthInside0X128: bigint;
  feeGrowthInside1X128: bigint;
}

interface UnclaimedFees {
  token0Fees: bigint;
  token1Fees: bigint;
}

interface LifetimeFees {
  token0LifetimeFees: bigint;
  token1LifetimeFees: bigint;
}

interface CollectedFeesEstimate {
  token0CollectedEstimate: bigint;
  token1CollectedEstimate: bigint;
}

interface ComprehensiveFeeAnalysis {
  unclaimed: UnclaimedFees;
  lifetime: LifetimeFees;
  collectedEstimate: CollectedFeesEstimate;
}

interface CollectedFees {
  token: Address;
  amount: bigint;
}

function calculatePositionIdV4(
  owner: Address,
  tickLower: number,
  tickUpper: number,
  salt: `0x${string}` = '0x0000000000000000000000000000000000000000000000000000000000000000',
): `0x${string}` {
  // Official Position.sol implementation:
  // positionKey = keccak256(abi.encodePacked(owner, tickLower, tickUpper, salt))
  const encoded = encodePacked(['address', 'int24', 'int24', 'bytes32'], [owner, tickLower, tickUpper, salt]);

  const positionId = keccak256(encoded);
  console.log(`    🔧 Calculated positionId (encodePacked): ${positionId}`);
  return positionId;
}

// Helper: check for native ETH
function isNativeETH(address: Address): boolean {
  return address.toLowerCase() === '0x0000000000000000000000000000000000000000';
}

// Helper: decode packed position info
function decodePositionInfo(value: bigint) {
  return {
    getTickUpper: () => {
      const raw = Number((value >> 32n) & 0xffffffn);
      return raw >= 0x800000 ? raw - 0x1000000 : raw;
    },
    getTickLower: () => {
      const raw = Number((value >> 8n) & 0xffffffn);
      return raw >= 0x800000 ? raw - 0x1000000 : raw;
    },
  };
}

function calculateUnclaimedFeesV4(
  liquidity: bigint,
  feeGrowthInside0Current: bigint,
  feeGrowthInside1Current: bigint,
  feeGrowthInside0Last: bigint,
  feeGrowthInside1Last: bigint,
): UnclaimedFees {
  const Q128 = 2n ** 128n;

  // @saucepoint's formula: (current - last) * liquidity / 2^128
  const feeGrowthDelta0 =
    feeGrowthInside0Current >= feeGrowthInside0Last ? feeGrowthInside0Current - feeGrowthInside0Last : 0n;

  const feeGrowthDelta1 =
    feeGrowthInside1Current >= feeGrowthInside1Last ? feeGrowthInside1Current - feeGrowthInside1Last : 0n;

  const unclaimedFee0 = (feeGrowthDelta0 * liquidity) / Q128;
  const unclaimedFee1 = (feeGrowthDelta1 * liquidity) / Q128;

  return {
    token0Fees: unclaimedFee0,
    token1Fees: unclaimedFee1,
  };
}

function calculateLifetimeFeesV4(
  liquidity: bigint,
  feeGrowthInside0Current: bigint,
  feeGrowthInside1Current: bigint,
): LifetimeFees {
  const Q128 = 2n ** 128n;

  // @saucepoint's formula: feeGrowthCurrent * liquidity / 2^128 (no delta calculation)
  const token0LifetimeFees = (feeGrowthInside0Current * liquidity) / Q128;
  const token1LifetimeFees = (feeGrowthInside1Current * liquidity) / Q128;

  return {
    token0LifetimeFees,
    token1LifetimeFees,
  };
}

function calculateCollectedFeesEstimate(
  lifetimeFees: LifetimeFees,
  unclaimedFees: UnclaimedFees,
): CollectedFeesEstimate {
  // @saucepoint's formula: lifetime fees - uncollected fees = collected fees
  return {
    token0CollectedEstimate: lifetimeFees.token0LifetimeFees - unclaimedFees.token0Fees,
    token1CollectedEstimate: lifetimeFees.token1LifetimeFees - unclaimedFees.token1Fees,
  };
}

function performComprehensiveFeeAnalysis(
  liquidity: bigint,
  feeGrowthInside0Current: bigint,
  feeGrowthInside1Current: bigint,
  feeGrowthInside0Last: bigint,
  feeGrowthInside1Last: bigint,
): ComprehensiveFeeAnalysis {
  // Calculate all three types of fees using @saucepoint's methods
  const unclaimed = calculateUnclaimedFeesV4(
    liquidity,
    feeGrowthInside0Current,
    feeGrowthInside1Current,
    feeGrowthInside0Last,
    feeGrowthInside1Last,
  );

  const lifetime = calculateLifetimeFeesV4(liquidity, feeGrowthInside0Current, feeGrowthInside1Current);

  const collectedEstimate = calculateCollectedFeesEstimate(lifetime, unclaimed);

  return {
    unclaimed,
    lifetime,
    collectedEstimate,
  };
}

async function getStoredPositionInfoV4(
  positionDetails: PositionDetails,
  tokenId: bigint,
  owner: Address,
): Promise<StoredPositionInfo> {
  const poolId = positionDetails.poolId;
  const tickLower = positionDetails.tickLower;
  const tickUpper = positionDetails.tickUpper;

  console.log(`    🔧 Using CORRECT poolId from infoValue: ${poolId}`);

  const correctSalt = `0x${tokenId.toString(16).padStart(64, '0')}` as `0x${string}`;
  console.log(`    🔍 Using PositionManager's correct salt: bytes32(tokenId) = ${correctSalt}`);

  try {
    // Method 1: Use StateView's parameterized function (preferred)
    console.log(`    🔍 Method 1: Using StateView.getPositionInfo with CORRECT parameters`);

    const result = await publicClient.readContract({
      address: CONTRACTS.STATE_VIEW,
      abi: STATE_VIEW_ABI,
      functionName: 'getPositionInfo',
      args: [poolId, owner, tickLower, tickUpper, correctSalt],
    });

    const [liquidity, feeGrowthInside0Last, feeGrowthInside1Last] = result as [bigint, bigint, bigint];
    console.log(`    🔍 Direct method result:`, result);

    if (liquidity > 0n || feeGrowthInside0Last > 0n || feeGrowthInside1Last > 0n) {
      console.log(`    ✅ Found valid data with CORRECT parameters!`);
      return {
        liquidity,
        feeGrowthInside0Last,
        feeGrowthInside1Last,
      };
    }

    // Method 2: Use the calculated positionId
    // console.log(`    🔍 Method 2: Using calculated positionId`);
    // const positionId = calculatePositionIdV4(owner, tickLower, tickUpper, correctSalt);

    // const result2 = await publicClient.readContract({
    //   address: CONTRACTS.STATE_VIEW,
    //   abi: STATE_VIEW_ABI,
    //   functionName: 'getPositionInfo',
    //   args: [poolId, positionId],
    // });

    // const [liquidity2, feeGrowthInside0Last2, feeGrowthInside1Last2] = result2 as [bigint, bigint, bigint];
    // console.log(`    🔍 Calculated positionId method result:`, result2);

    // if (liquidity2 > 0n || feeGrowthInside0Last2 > 0n || feeGrowthInside1Last2 > 0n) {
    //   console.log(`    ✅ Found valid data with calculated positionId: ${positionId}`);
    //   return {
    //     liquidity: liquidity2,
    //     feeGrowthInside0Last: feeGrowthInside0Last2,
    //     feeGrowthInside1Last: feeGrowthInside1Last2,
    //   };
    // }
  } catch (error) {
    console.log(`    ❌ Error with correct parameters:`, error);
  }

  console.log(`    ⚠️  No valid position data found even with CORRECT parameters`);
  console.log(`    💡 StateView might have limitations with this position type`);
  return {
    liquidity: 0n,
    feeGrowthInside0Last: 0n,
    feeGrowthInside1Last: 0n,
  };
}

async function getCurrentFeeGrowthV4(positionDetails: PositionDetails): Promise<CurrentFeeGrowth> {
  const poolId = positionDetails.poolId;
  const tickLower = positionDetails.tickLower;
  const tickUpper = positionDetails.tickUpper;

  console.log(`    🔍 Getting fee growth with CORRECT poolId: ${poolId}`);
  console.log(`    🔍 TickLower: ${tickLower}, TickUpper: ${tickUpper}`);

  try {
    const result = await publicClient.readContract({
      address: CONTRACTS.STATE_VIEW,
      abi: STATE_VIEW_ABI,
      functionName: 'getFeeGrowthInside',
      args: [poolId, tickLower, tickUpper],
    });

    const [feeGrowthInside0X128, feeGrowthInside1X128] = result as [bigint, bigint];
    console.log(`    🔍 Fee growth result:`, result);

    return {
      feeGrowthInside0X128,
      feeGrowthInside1X128,
    };
  } catch (error) {
    console.log(`    ❌ Error getting fee growth:`, error);
    return {
      feeGrowthInside0X128: 0n,
      feeGrowthInside1X128: 0n,
    };
  }
}

// Step 1: Retrieve all position tokenIds for a given owner
async function getPositionTokenIds(owner: Address): Promise<bigint[]> {
  const headers = {
    Authorization: 'Bearer ' + process.env.GRAPH_KEY,
  };

  const GET_POSITIONS_QUERY = `
    query GetPositions($owner: String!) {
      positions(where: { owner: $owner }) {
        tokenId
        owner
        id
      }
    }
  `;

  const response = await request<{ positions: any[] }>(
    UNICHAIN_SUBGRAPH_URL,
    GET_POSITIONS_QUERY,
    { owner: owner.toLowerCase() },
    headers,
  );

  return response.positions.map((p) => BigInt(p.tokenId));
}

async function fetchTokenDecimals(tokenAddress: Address): Promise<number> {
  const raw = await publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ABI,
    functionName: 'decimals',
  });
  return Number(raw);
}

// Step 2: Fetch current pool and position info from the contract
async function getPositionDetails(tokenId: bigint): Promise<PositionDetails> {
  const result = await publicClient.readContract({
    address: CONTRACTS.POSITION_MANAGER,
    abi: POSITION_MANAGER_ABI,
    functionName: 'getPoolAndPositionInfo',
    args: [tokenId],
  });

  const [poolKey, infoValue] = result as [
    {
      currency0: Address;
      currency1: Address;
      fee: number;
      tickSpacing: number;
      hooks: Address;
    },
    bigint,
  ];

  const liquidity = (await publicClient.readContract({
    address: CONTRACTS.POSITION_MANAGER,
    abi: POSITION_MANAGER_ABI,
    functionName: 'getPositionLiquidity',
    args: [tokenId],
  })) as bigint;

  const positionInfo = decodePositionInfo(infoValue);
  const currency0 = isNativeETH(poolKey.currency0)
    ? Ether.onChain(unichain.id)
    : new Token(unichain.id, poolKey.currency0, await fetchTokenDecimals(poolKey.currency0), '');

  const currency1 = new Token(unichain.id, poolKey.currency1, await fetchTokenDecimals(poolKey.currency1), '');

  const poolId = Pool.getPoolId(currency0, currency1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks) as `0x${string}`;

  return {
    tokenId,
    tickLower: positionInfo.getTickLower(),
    tickUpper: positionInfo.getTickUpper(),
    liquidity,
    poolId,
    poolKey: {
      currency0: poolKey.currency0,
      currency1: poolKey.currency1,
      fee: poolKey.fee,
      tickSpacing: poolKey.tickSpacing,
      hooks: poolKey.hooks,
    },
  };
}

async function collectFeesViaMulticall(tokenId: bigint, userAddress: Address) {
  const account = getWalletAccount();

  // 1. Fetch position details
  const positionDetails = await getPositionDetails(tokenId);

  // Build currency0 / currency1
  let currency0: Currency;
  if (isNativeETH(positionDetails.poolKey.currency0)) {
    currency0 = Ether.onChain(unichain.id);
  } else {
    const decimals0 = await fetchTokenDecimals(positionDetails.poolKey.currency0);
    currency0 = new Token(unichain.id, positionDetails.poolKey.currency0, decimals0, '');
  }

  const decimals1 = await fetchTokenDecimals(positionDetails.poolKey.currency1);
  const currency1 = new Token(unichain.id, positionDetails.poolKey.currency1, decimals1, '');

  // Use poolId for pool state
  const poolId = positionDetails.poolId;

  // Read slot0 and liquidity with poolId
  const [slot0, currentLiquidity] = await Promise.all([
    publicClient.readContract({
      address: CONTRACTS.STATE_VIEW,
      abi: STATE_VIEW_ABI,
      functionName: 'getSlot0',
      args: [poolId],
    }),
    publicClient.readContract({
      address: CONTRACTS.STATE_VIEW,
      abi: STATE_VIEW_ABI,
      functionName: 'getLiquidity',
      args: [poolId],
    }),
  ]);

  const sqrtPriceX96Current = (slot0 as any)[0] as bigint;
  const currentTick = (slot0 as any)[1] as number;
  const liquidityOnChain = currentLiquidity as bigint;

  // Instantiate a Pool with the latest on‐chain state
  const pool = new Pool(
    currency0,
    currency1,
    positionDetails.poolKey.fee,
    positionDetails.poolKey.tickSpacing,
    positionDetails.poolKey.hooks,
    sqrtPriceX96Current.toString(),
    liquidityOnChain.toString(),
    currentTick,
  );

  // 2. Build a Position instance
  const position = new Position({
    pool,
    tickLower: positionDetails.tickLower,
    tickUpper: positionDetails.tickUpper,
    liquidity: positionDetails.liquidity.toString(),
  });

  // 3. Get the ETH balance before transaction
  const ethBalanceBefore = await publicClient.getBalance({ address: userAddress });

  // 4. Prepare slippageTolerance = 0% (not relevant for fee collection)
  const slippageTolerance = new Percent(JSBI.BigInt(0), JSBI.BigInt(10_000));

  // 5. Calculate deadline (current timestamp + 20 minutes)
  const block = await publicClient.getBlock({ blockTag: 'latest' });
  const currentTimestamp = Number(block.timestamp);
  const deadline = (currentTimestamp + 20 * 60).toString();

  // 6. Create CollectOptions and call collectCallParameters
  const collectOptions = {
    tokenId: tokenId.toString() as BigintIsh,
    recipient: userAddress,
    slippageTolerance,
    deadline,
    hookData: '0x',
  };

  const { calldata, value } = V4PositionManager.collectCallParameters(position, collectOptions);

  // 7. Send multicall transaction
  const txHash = await walletClient.writeContract({
    account,
    chain: unichain,
    address: CONTRACTS.POSITION_MANAGER,
    abi: POSITION_MANAGER_ABI,
    functionName: 'multicall',
    args: [[calldata]],
    value: BigInt(value),
  });

  console.log(`✅ collect transaction submitted: ${txHash}`);

  // 8. Wait for confirmation
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });

  // 9. Verify collected fees
  const collectedFees = await verifyFeeCollection(receipt, userAddress, positionDetails, ethBalanceBefore);

  return { txHash, receipt, collectedFees, positionDetails };
}

// Step 7: Verify collected fees
async function verifyFeeCollection(
  receipt: any,
  userAddress: Address,
  positionDetails: PositionDetails,
  ethBalanceBefore: bigint,
): Promise<CollectedFees[]> {
  const collectedFees: CollectedFees[] = [];

  // Check ERC-20 Transfer events
  const transferSignature = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const erc20Transfers = receipt.logs
    .filter(
      (log: any) =>
        log.topics[0] === transferSignature &&
        log.topics[2]?.toLowerCase().includes(userAddress.slice(2).toLowerCase()),
    )
    .map((log: any) => ({
      token: log.address as Address,
      amount: BigInt(log.data),
    }));

  collectedFees.push(...erc20Transfers);

  // Check native ETH balance difference
  const hasNativeETH = isNativeETH(positionDetails.poolKey.currency0);

  if (hasNativeETH) {
    const ethBalanceAfter = await publicClient.getBalance({ address: userAddress });
    const ethChange = ethBalanceAfter - ethBalanceBefore;

    console.log(`    Native ETH balance before: ${ethBalanceBefore.toString()}`);
    if (ethChange > 0n) {
      collectedFees.push({
        token: '0x0000000000000000000000000000000000000000',
        amount: ethChange,
      });
      console.log(`✅ Native ETH received: ${ethChange.toString()}`);
    } else {
      console.warn('⚠️ No net ETH received. Fee may have been 0 or offset by gas cost.');
    }
  }

  return collectedFees;
}

// 🆕 NEW: Format fee display with proper decimals and symbols (ENHANCED)
async function formatFeeDisplay(
  feeAmount: bigint,
  tokenAddress: Address,
  tokenDecimals: number,
  tokenSymbol: string = '',
): Promise<string> {
  if (feeAmount === 0n) return `0 ${tokenSymbol}`;

  const divisor = BigInt(10 ** tokenDecimals);
  const wholePart = feeAmount / divisor;
  const fractionalPart = feeAmount % divisor;

  // Convert to number for better formatting of very small amounts
  const fullNumber = Number(feeAmount) / Number(divisor);

  // For very small numbers, use scientific notation
  if (fullNumber < 0.0001 && fullNumber > 0) {
    return `${fullNumber.toExponential(3)} ${tokenSymbol}`;
  }

  // For normal amounts, use standard decimal notation
  if (fractionalPart === 0n) {
    return `${wholePart.toString()} ${tokenSymbol}`;
  }

  const fractionalStr = fractionalPart.toString().padStart(tokenDecimals, '0');
  const trimmedFractional = fractionalStr.replace(/0+$/, '');

  if (trimmedFractional === '') {
    return `${wholePart.toString()} ${tokenSymbol}`;
  }

  // Limit decimal places for readability
  const decimalPlaces = Math.min(trimmedFractional.length, 8);
  const shortFractional = trimmedFractional.substring(0, decimalPlaces);

  return `${wholePart.toString()}.${shortFractional} ${tokenSymbol}`;
}

// 🆕 ENHANCED: Main flow with comprehensive fee analysis
async function collectFeesWithLifetimeAnalysis(userAddress: Address) {
  try {
    console.log(`🔍 Step 1: Pool and position identification for user: ${userAddress}...`);

    const tokenIds = await getPositionTokenIds(userAddress);
    console.log(`📍 Found: ${tokenIds.length} positions on Unichain`);

    if (tokenIds.length === 0) {
      console.log('❌ No positions found');
      return;
    }

    const tokenId = tokenIds[0];
    console.log(`\n🔄 Processing position: ${tokenId}`);

    console.log('📋 Step 2: Fetching current position information...');
    const positionDetails = await getPositionDetails(tokenId);

    console.log('  Pool information:');
    console.log(
      `    Token0: ${positionDetails.poolKey.currency0} ${
        isNativeETH(positionDetails.poolKey.currency0) ? '(Native ETH)' : ''
      }`,
    );
    console.log(
      `    Token1: ${positionDetails.poolKey.currency1} ${
        isNativeETH(positionDetails.poolKey.currency1) ? '(Native ETH)' : ''
      }`,
    );
    console.log(`    Fee: ${positionDetails.poolKey.fee / 10000}%`);
    console.log(`    Tick Range: ${positionDetails.tickLower} to ${positionDetails.tickUpper}`);
    console.log(`    Liquidity: ${positionDetails.liquidity.toString()}`);
    console.log(`    Pool ID: ${positionDetails.poolId}`);

    console.log('\n📊 Step 2 (continued): Fetching stored position information with CORRECT poolId...');
    const storedPositionInfo = await getStoredPositionInfoV4(positionDetails, tokenId, CONTRACTS.POSITION_MANAGER);

    console.log('  Stored position state (using CORRECT poolId from infoValue):');
    console.log(`    Stored liquidity: ${storedPositionInfo.liquidity.toString()}`);
    console.log(`    feeGrowthInside0Last: ${storedPositionInfo.feeGrowthInside0Last.toString()}`);
    console.log(`    feeGrowthInside1Last: ${storedPositionInfo.feeGrowthInside1Last.toString()}`);

    console.log('\n📈 Step 3: Fetching latest feeGrowthInside with CORRECT poolId...');
    const currentFeeGrowth = await getCurrentFeeGrowthV4(positionDetails);

    console.log('  Current fee growth state (using CORRECT poolId):');
    console.log(`    feeGrowthInside0X128: ${currentFeeGrowth.feeGrowthInside0X128.toString()}`);
    console.log(`    feeGrowthInside1X128: ${currentFeeGrowth.feeGrowthInside1X128.toString()}`);

    console.log('\n🧮 Step 4: Comprehensive Fee Analysis (@saucepoint methodology)...');

    if (storedPositionInfo.liquidity === 0n) {
      console.log('  ⚠️  Cannot calculate fees: No valid position data found');
      console.log('  💡 This might indicate StateView limitations');
      console.log('  🚀 Proceeding with fee collection anyway - PositionManager will handle calculation internally');
    } else {
      // 🆕 NEW: Comprehensive fee analysis using all @saucepoint methods
      const feeAnalysis = performComprehensiveFeeAnalysis(
        storedPositionInfo.liquidity,
        currentFeeGrowth.feeGrowthInside0X128,
        currentFeeGrowth.feeGrowthInside1X128,
        storedPositionInfo.feeGrowthInside0Last,
        storedPositionInfo.feeGrowthInside1Last,
      );

      // Get token details for formatting
      const token0Decimals = isNativeETH(positionDetails.poolKey.currency0)
        ? 18
        : await fetchTokenDecimals(positionDetails.poolKey.currency0);
      const token1Decimals = await fetchTokenDecimals(positionDetails.poolKey.currency1);

      const token0Symbol = isNativeETH(positionDetails.poolKey.currency0) ? 'ETH' : 'TKN0';
      const token1Symbol = 'TKN1';

      console.log('\n  🎯 COMPREHENSIVE FEE ANALYSIS (@saucepoint methodology):');
      console.log('  ╔══════════════════════════════════════════════════════════════╗');
      console.log('  ║                      UNCLAIMED FEES                         ║');
      console.log('  ║  (Ready to collect - current pending fees)                  ║');
      console.log('  ╠══════════════════════════════════════════════════════════════╣');
      console.log(
        `  ║  Token0: ${await formatFeeDisplay(
          feeAnalysis.unclaimed.token0Fees,
          positionDetails.poolKey.currency0,
          token0Decimals,
          token0Symbol,
        )}`,
      );
      console.log(
        `  ║  Token1: ${await formatFeeDisplay(
          feeAnalysis.unclaimed.token1Fees,
          positionDetails.poolKey.currency1,
          token1Decimals,
          token1Symbol,
        )}`,
      );
      console.log('  ╚══════════════════════════════════════════════════════════════╝');

      console.log('\n  ╔══════════════════════════════════════════════════════════════╗');
      console.log('  ║                      LIFETIME FEES                          ║');
      console.log('  ║  (Total fees if never collected since position creation)    ║');
      console.log('  ╠══════════════════════════════════════════════════════════════╣');
      console.log(
        `  ║  Token0: ${await formatFeeDisplay(
          feeAnalysis.lifetime.token0LifetimeFees,
          positionDetails.poolKey.currency0,
          token0Decimals,
          token0Symbol,
        )}`,
      );
      console.log(
        `  ║  Token1: ${await formatFeeDisplay(
          feeAnalysis.lifetime.token1LifetimeFees,
          positionDetails.poolKey.currency1,
          token1Decimals,
          token1Symbol,
        )}`,
      );
      console.log('  ╚══════════════════════════════════════════════════════════════╝');

      console.log('\n  ╔══════════════════════════════════════════════════════════════╗');
      console.log('  ║                   ESTIMATED COLLECTED FEES                  ║');
      console.log('  ║  (Estimated fees already collected in the past)             ║');
      console.log('  ╠══════════════════════════════════════════════════════════════╣');
      console.log(
        `  ║  Token0: ${await formatFeeDisplay(
          feeAnalysis.collectedEstimate.token0CollectedEstimate,
          positionDetails.poolKey.currency0,
          token0Decimals,
          token0Symbol,
        )}`,
      );
      console.log(
        `  ║  Token1: ${await formatFeeDisplay(
          feeAnalysis.collectedEstimate.token1CollectedEstimate,
          positionDetails.poolKey.currency1,
          token1Decimals,
          token1Symbol,
        )}`,
      );
      console.log('  ╚══════════════════════════════════════════════════════════════╝');

      console.log('\n  📊 Fee Analysis Summary:');
      if (feeAnalysis.unclaimed.token0Fees === 0n && feeAnalysis.unclaimed.token1Fees === 0n) {
        console.log('    ℹ️  No unclaimed fees - might indicate no recent trading activity');
      } else {
        console.log('    🎉 Fees available for collection!');

        // Check for very small ETH amounts
        const ethAmount = Number(feeAnalysis.unclaimed.token0Fees) / 1e18;
        if (isNativeETH(positionDetails.poolKey.currency0) && ethAmount < 0.0001 && ethAmount > 0) {
          console.log('    ⚠️  ETH fee is very small and may be offset by gas costs');
        }
      }

      console.log(
        `    💡 Collection Rate: ${
          feeAnalysis.lifetime.token0LifetimeFees > 0n
            ? (
                (feeAnalysis.collectedEstimate.token0CollectedEstimate * 100n) /
                feeAnalysis.lifetime.token0LifetimeFees
              ).toString()
            : '0'
        }% of lifetime fees have been collected so far`,
      );
    }

    console.log('\n🚀 Steps 5-6: Creating and executing fee collection transaction...');
    const result = await collectFeesViaMulticall(tokenId, userAddress);

    console.log(`✅ Transaction submitted: ${result.txHash}`);
    console.log('⏳ Awaiting confirmation...');

    console.log('\n🎯 Step 7: Result verification...');
    console.log('💰 Successfully collected fees:');
    result.collectedFees.forEach((fee) => {
      const tokenName = isNativeETH(fee.token) ? 'Native ETH' : fee.token;
      console.log(`  ${tokenName}: ${fee.amount.toString()}`);
    });

    console.log('\n🎉 Fee collection completed successfully with COMPREHENSIVE ANALYSIS!');
    console.log(`📄 Transaction: ${result.txHash}`);
    console.log(`📍 Position Details: Token ID ${tokenId}`);
  } catch (error) {
    console.error('❌ Enhanced fee collection error:', error);
    throw error;
  }
}

// Run the ENHANCED version with lifetime fee analysis
const yourAddress = '';

console.log(`🎯 RUNNING ENHANCED VERSION with @saucepoint LIFETIME FEE ANALYSIS`);
console.log(`✅ Comprehensive fee analysis: Unclaimed + Lifetime + Collected estimates`);
console.log(`✅ All @saucepoint methodologies implemented`);

// collectFeesWithLifetimeAnalysis(yourAddress).catch(console.error);
