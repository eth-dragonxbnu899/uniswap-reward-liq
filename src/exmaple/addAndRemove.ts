import { Address } from 'viem';
import { unichain } from 'viem/chains';
import request from 'graphql-request';
import { Pool, Position, AddLiquidityOptions, RemoveLiquidityOptions, V4PositionManager } from '@uniswap/v4-sdk';
import { CurrencyAmount, Percent, Token, Ether, Currency } from '@uniswap/sdk-core';
import { getPublicClient, getWalletAccount, getWalletClient } from '../utils/client';
import { POSITION_MANAGER_ABI, STATE_VIEW_ABI, ERC20_ABI, PERMIT2_ABI } from '../abis';
import { CONTRACTS, PERMIT2_TYPES } from '../config/config';
import logger from '../utils/logger';
import JSBI from 'jsbi';

function isNativeETH(address: Address): boolean {
  return address.toLowerCase() === '0x0000000000000000000000000000000000000000';
}
// Constants
const UNICHAIN_SUBGRAPH_URL =
  'https://gateway.thegraph.com/api/subgraphs/id/EoCvJ5tyMLMJcTnLQwWpjAtPdn74PcrZgzfcT5bYxNBH';

// Interfaces
interface SubgraphPosition {
  id: string;
  tokenId: string;
  owner: string;
}

interface EnhancedPositionDetails {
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
  poolId: string;
  token0: Currency; // Changed from Token to Currency to support Ether
  token1: Token;
  currentTick: number;
  sqrtPriceX96: string;
  poolLiquidity: string;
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

// Helper functions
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

async function fetchTokenDecimals(tokenAddress: Address): Promise<number> {
  const publicClient = getPublicClient();
  const raw = await publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ABI,
    functionName: 'decimals',
  });
  return Number(raw);
}

async function getTokenSymbol(tokenAddress: Address): Promise<string> {
  try {
    const publicClient = getPublicClient();
    const symbol = await publicClient.readContract({
      address: tokenAddress,
      abi: ERC20_ABI,
      functionName: 'symbol',
    });
    return symbol as string;
  } catch (error) {
    logger.warn(`Failed to get symbol for ${tokenAddress}: ${error}`);
    return 'UNKNOWN';
  }
}

async function getTokenName(tokenAddress: Address): Promise<string> {
  try {
    const publicClient = getPublicClient();
    const name = await publicClient.readContract({
      address: tokenAddress,
      abi: ERC20_ABI,
      functionName: 'name',
    });
    return name as string;
  } catch (error) {
    logger.warn(`Failed to get name for ${tokenAddress}: ${error}`);
    return 'Unknown Token';
  }
}

// Get position IDs from subgraph
async function getPositionIds(owner: Address): Promise<bigint[]> {
  const headers = {
    Authorization: 'Bearer ' + process.env.GRAPH_KEY,
  };

  const response = await request<{ positions: SubgraphPosition[] }>(
    UNICHAIN_SUBGRAPH_URL,
    GET_POSITIONS_QUERY,
    { owner: owner.toLowerCase() },
    headers,
  );

  return response.positions.map((p) => BigInt(p.tokenId));
}

// Get enhanced position details with current pool state
async function getPositionDetails(tokenId: bigint): Promise<EnhancedPositionDetails> {
  const publicClient = getPublicClient();

  // Get pool key and packed position info
  const [poolKey, infoValue] = (await publicClient.readContract({
    address: CONTRACTS.POSITION_MANAGER,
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
    address: CONTRACTS.POSITION_MANAGER,
    abi: POSITION_MANAGER_ABI,
    functionName: 'getPositionLiquidity',
    args: [tokenId],
  })) as bigint;

  // Decode packed position info
  const positionInfo = decodePositionInfo(infoValue);

  // Create token instances with proper error handling
  let token0: Currency;
  if (isNativeETH(poolKey.currency0)) {
    // For native ETH, use Ether.onChain instead of Token
    token0 = Ether.onChain(unichain.id);
    logger.info(`Using Ether.onChain for token0 (native ETH)`);
  } else {
    try {
      const decimals0 = await fetchTokenDecimals(poolKey.currency0);
      const symbol0 = await getTokenSymbol(poolKey.currency0);
      const name0 = await getTokenName(poolKey.currency0);
      token0 = new Token(unichain.id, poolKey.currency0, decimals0, symbol0, name0);
    } catch (error) {
      logger.warn(`Failed to get token0 details, using defaults: ${error}`);
      token0 = new Token(unichain.id, poolKey.currency0, 18, 'TOKEN0', 'Token0');
    }
  }

  let token1: Token;
  try {
    const decimals1 = await fetchTokenDecimals(poolKey.currency1);
    const symbol1 = await getTokenSymbol(poolKey.currency1);
    const name1 = await getTokenName(poolKey.currency1);
    token1 = new Token(unichain.id, poolKey.currency1, decimals1, symbol1, name1);
  } catch (error) {
    logger.warn(`Failed to get token1 details, using defaults: ${error}`);
    token1 = new Token(unichain.id, poolKey.currency1, 18, 'TOKEN1', 'Token1');
  }

  // Calculate poolId
  const poolId = Pool.getPoolId(token0, token1, poolKey.fee, poolKey.tickSpacing, poolKey.hooks) as `0x${string}`;

  // Get current pool state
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

  const sqrtPriceX96 = (slot0 as any)[0] as bigint;
  const currentTick = (slot0 as any)[1] as number;
  const poolLiquidity = currentLiquidity as bigint;

  return {
    tokenId,
    tickLower: positionInfo.getTickLower(),
    tickUpper: positionInfo.getTickUpper(),
    liquidity,
    poolKey,
    poolId,
    token0,
    token1,
    currentTick,
    sqrtPriceX96: sqrtPriceX96.toString(),
    poolLiquidity: poolLiquidity.toString(),
  };
}

// Add liquidity to existing position using Permit2
async function addLiquidityToPosition(
  positionDetails: EnhancedPositionDetails,
  amount0: string,
  amount1: string,
  slippageTolerance: number = 0.05,
  usePermit2: boolean = true,
): Promise<any> {
  const walletClient = getWalletClient();
  const publicClient = getPublicClient();
  const account = getWalletAccount();

  logger.info(`Adding liquidity to position ${positionDetails.tokenId}`);
  logger.info(`Pool: ${positionDetails.token0.symbol}/${positionDetails.token1.symbol}`);
  logger.info(
    `Token0 address: ${positionDetails.token0.isNative ? 'NATIVE_ETH' : (positionDetails.token0 as Token).address}`,
  );
  logger.info(`Token1 address: ${positionDetails.token1.address}`);
  logger.info(`Token0 decimals: ${positionDetails.token0.decimals}`);
  logger.info(`Token1 decimals: ${positionDetails.token1.decimals}`);

  // Create Pool instance
  const pool = new Pool(
    positionDetails.token0,
    positionDetails.token1,
    positionDetails.poolKey.fee,
    positionDetails.poolKey.tickSpacing,
    positionDetails.poolKey.hooks,
    positionDetails.sqrtPriceX96,
    positionDetails.poolLiquidity,
    positionDetails.currentTick,
  );

  // For native ETH positions, we need to use smaller amounts
  let adjustedAmount0 = amount0;
  let adjustedAmount1 = amount1;

  if (positionDetails.token0.isNative) {
    // Use smaller amount for ETH - 0.001 ETH instead of 0.1 ETH
    adjustedAmount0 = '1000000000000000'; // 0.001 ETH
    logger.info(`Adjusted ETH amount to: ${adjustedAmount0} (0.001 ETH)`);
  }

  // Adjust token1 amount proportionally if it's a stablecoin
  if (positionDetails.token1.decimals === 6) {
    // Likely USDC
    adjustedAmount1 = '1000000'; // 1 USDC
    logger.info(`Adjusted token1 amount to: ${adjustedAmount1} (1 token)`);
  }

  // Create currency amounts
  const amount0Currency = CurrencyAmount.fromRawAmount(positionDetails.token0, adjustedAmount0);
  const amount1Currency = CurrencyAmount.fromRawAmount(positionDetails.token1, adjustedAmount1);

  logger.info(`Adding: ${amount0Currency.toExact()} ${positionDetails.token0.symbol}`);
  logger.info(`Adding: ${amount1Currency.toExact()} ${positionDetails.token1.symbol}`);

  // Create Position from amounts
  const position = Position.fromAmounts({
    pool,
    tickLower: positionDetails.tickLower,
    tickUpper: positionDetails.tickUpper,
    amount0: amount0Currency.quotient,
    amount1: amount1Currency.quotient,
    useFullPrecision: true,
  });

  logger.info(`Position liquidity to add: ${position.liquidity.toString()}`);

  // Set up options
  const slippagePct = new Percent(Math.floor(slippageTolerance * 100), 10_000);
  const deadline = Math.floor(Date.now() / 1000) + 1200; // 20 minutes

  // Check if we're dealing with native ETH
  const hasNativeETH = positionDetails.token0.isNative;

  // Base options for IncreaseLiquidityOptions
  const addOpts: AddLiquidityOptions = {
    // CommonOptions
    slippageTolerance: slippagePct,
    deadline: deadline.toString(),
    hookData: '0x',

    // ModifyPositionSpecificOptions (for IncreaseLiquidityOptions)
    tokenId: positionDetails.tokenId.toString(),

    // CommonAddLiquidityOptions - only include useNative if we have native ETH
    ...(hasNativeETH && { useNative: Ether.onChain(unichain.id) }),
  };

  // Configure Permit2 (if usePermit2 is enabled)
  if (usePermit2) {
    logger.info('🔐 Configuring Permit2...');

    // Generate Permit2 only for ERC20 tokens (not native ETH)
    const permitDetails = [];

    // Handle token1 (always ERC20 in current setup)
    try {
      const [, , nonce] = (await publicClient.readContract({
        account: getWalletAccount(),
        address: CONTRACTS.PERMIT2,
        abi: PERMIT2_ABI,
        functionName: 'allowance',
        args: [account.address, positionDetails.token1.address, CONTRACTS.POSITION_MANAGER],
      })) as [bigint, bigint, bigint];

      permitDetails.push({
        token: positionDetails.token1.address,
        amount: (2n ** 160n - 1n).toString(), // MAX_UINT160
        expiration: deadline.toString(),
        nonce: nonce.toString(),
      });

      logger.info(`Added token1 to permit details. Nonce: ${nonce.toString()}`);
    } catch (error) {
      logger.error(`Error getting Permit2 allowance for token1: ${error}`);
      throw new Error(`Failed to configure Permit2 for token1: ${error}`);
    }

    // Only include token0 in permit if it's not native ETH
    if (!positionDetails.token0.isNative) {
      try {
        const token0Address = (positionDetails.token0 as Token).address;
        const [, , nonce] = (await publicClient.readContract({
          account: getWalletAccount(),
          address: CONTRACTS.PERMIT2,
          abi: PERMIT2_ABI,
          functionName: 'allowance',
          args: [account.address, token0Address, CONTRACTS.POSITION_MANAGER],
        })) as [bigint, bigint, bigint];

        permitDetails.push({
          token: token0Address,
          amount: (2n ** 160n - 1n).toString(), // MAX_UINT160
          expiration: deadline.toString(),
          nonce: nonce.toString(),
        });

        logger.info(`Added token0 to permit details. Nonce: ${nonce.toString()}`);
      } catch (error) {
        logger.error(`Error getting Permit2 allowance for token0: ${error}`);
        throw new Error(`Failed to configure Permit2 for token0: ${error}`);
      }
    }

    if (permitDetails.length > 0) {
      const permitData = {
        details: permitDetails,
        spender: CONTRACTS.POSITION_MANAGER,
        sigDeadline: deadline.toString(),
      };

      logger.info(`Permit data:`, permitData);

      // Permit2 signature
      try {
        logger.info('📝 Signing Permit2 data...');

        const signature = await walletClient.signTypedData({
          account,
          domain: {
            name: 'Permit2',
            chainId: unichain.id,
            verifyingContract: CONTRACTS.PERMIT2,
          },
          types: PERMIT2_TYPES,
          primaryType: 'PermitBatch',
          message: permitData,
        });

        (addOpts as any).batchPermit = {
          owner: account.address,
          permitBatch: permitData,
          signature,
        };

        logger.info(`✅ Permit2 signature successful!`);
        logger.info(`Signature: ${signature.substring(0, 20)}...`);
      } catch (error) {
        logger.error(`Error signing Permit2 data: ${error}`);
        throw new Error(`Failed to sign Permit2 data: ${error}`);
      }
    }
  }

  logger.info(
    `AddLiquidityOptions:`,
    JSON.stringify(
      {
        slippageTolerance: `${slippageTolerance * 100}%`,
        deadline: addOpts.deadline,
        hookData: addOpts.hookData,
        tokenId: addOpts.tokenId,
        useNative: hasNativeETH ? 'Ether.onChain(130)' : undefined,
        batchPermit: (addOpts as any).batchPermit ? 'Present' : 'None',
      },
      null,
      2,
    ),
  );

  // Build calldata
  try {
    logger.info(`🔧 Generating calldata for add liquidity...`);
    logger.info(`Position details:`, {
      tokenId: positionDetails.tokenId.toString(),
      tickLower: positionDetails.tickLower,
      tickUpper: positionDetails.tickUpper,
      token0Symbol: positionDetails.token0.symbol,
      token1Symbol: positionDetails.token1.symbol,
      token0IsNative: positionDetails.token0.isNative,
    });

    const { calldata, value } = V4PositionManager.addCallParameters(position, addOpts);

    logger.info(`✅ Calldata generated successfully!`);
    logger.info(`Generated calldata length: ${calldata.length}`);
    logger.info(`ETH value required: ${value.toString()}`);
    logger.info(`Calldata preview: ${calldata.substring(0, 100)}...`);

    // Check user's ETH balance before transaction
    const ethBalance = await publicClient.getBalance({ address: account.address });
    logger.info(`User ETH balance: ${ethBalance.toString()}`);

    if (BigInt(value) > ethBalance) {
      throw new Error(`Insufficient ETH balance. Required: ${value}, Available: ${ethBalance}`);
    }

    logger.info(`🚀 Sending transaction with Permit2...`);

    // Send transaction
    const txHash = await walletClient.writeContract({
      account,
      address: CONTRACTS.POSITION_MANAGER,
      chain: unichain,
      abi: POSITION_MANAGER_ABI,
      functionName: 'multicall',
      args: [[calldata]],
      value: BigInt(value.toString()),
    });

    logger.info(`Add liquidity transaction sent: ${txHash}`);

    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });

    return {
      status: 'liquidity_added',
      tokenId: positionDetails.tokenId,
      txHash: receipt.transactionHash,
      addedAmounts: {
        amount0: amount0Currency.toExact(),
        amount1: amount1Currency.toExact(),
      },
    };
  } catch (error: any) {
    logger.error(`❌ Error in addLiquidityToPosition:`, error);

    // Add specific error handling for common issues
    if (error.message?.includes('AllowanceExpired') || error.message?.includes('0xd81b2f2e')) {
      throw new Error(`Permit2 allowance error. Please ensure Permit2 is properly configured.`);
    }

    if (error.message?.includes('insufficient funds')) {
      throw new Error(`Insufficient ETH balance for transaction.`);
    }

    if (error.message?.includes('execution reverted')) {
      throw new Error(`Transaction reverted. This might be due to slippage, Permit2 issues, or other pool conditions.`);
    }

    throw error;
  }
}

// Remove position completely
async function removePosition(
  positionDetails: EnhancedPositionDetails,
  slippageTolerance: number = 0.05,
): Promise<any> {
  const walletClient = getWalletClient();
  const publicClient = getPublicClient();
  const account = getWalletAccount();

  logger.info(`Removing position ${positionDetails.tokenId} completely`);

  // Create Pool instance
  const pool = new Pool(
    positionDetails.token0,
    positionDetails.token1,
    positionDetails.poolKey.fee,
    positionDetails.poolKey.tickSpacing,
    positionDetails.poolKey.hooks,
    positionDetails.sqrtPriceX96,
    0, // liquidity not needed for removal
    positionDetails.currentTick,
  );

  // Create Position instance
  const position = new Position({
    pool,
    liquidity: JSBI.BigInt(positionDetails.liquidity.toString()),
    tickLower: positionDetails.tickLower,
    tickUpper: positionDetails.tickUpper,
  });

  // Set up options
  const slippagePct = new Percent(Math.floor(slippageTolerance * 100), 10_000);
  const deadline = (Math.floor(Date.now() / 1000) + 1200).toString(); // 20 minutes

  const removeOpts: RemoveLiquidityOptions = {
    slippageTolerance: slippagePct,
    deadline,
    tokenId: positionDetails.tokenId.toString(),
    liquidityPercentage: new Percent(50, 100), // 100%
    burnToken: true,
  };

  // Build calldata
  const { calldata, value } = V4PositionManager.removeCallParameters(position, removeOpts);

  // Send transaction
  const txHash = await walletClient.writeContract({
    account,
    address: CONTRACTS.POSITION_MANAGER,
    chain: unichain,
    abi: POSITION_MANAGER_ABI,
    functionName: 'multicall',
    args: [[calldata]],
    value: BigInt(value.toString()),
  });

  logger.info(`Remove position transaction sent: ${txHash}`);

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });

  return {
    status: 'position_removed',
    tokenId: positionDetails.tokenId,
    txHash: receipt.transactionHash,
  };
}

// Main test workflow
export async function testAddAndRemoveWorkflow(userAddress: Address) {
  try {
    logger.info('🚀 Starting Add & Remove Position Test Workflow');
    logger.info(`User Address: ${userAddress}`);

    const account = getWalletAccount();
    const publicClient = getPublicClient();

    // Step 1: Get user's existing positions
    logger.info('\n📋 Step 1: Fetching existing positions...');
    const tokenIds = await getPositionIds(userAddress);

    if (tokenIds.length === 0) {
      logger.error('❌ No existing positions found for this user');
      return;
    }

    logger.info(`Found ${tokenIds.length} positions`);

    // Step 2: Get details for the first position
    logger.info('\n🔍 Step 2: Getting details for first position...');
    const firstTokenId = tokenIds[4];
    const initialPositionDetails = await getPositionDetails(firstTokenId);

    logger.info(`Position ${firstTokenId}:`);
    logger.info(`  Token0: ${initialPositionDetails.token0.symbol}`);
    logger.info(`  Token1: ${initialPositionDetails.token1.symbol}`);
    logger.info(`  Fee: ${initialPositionDetails.poolKey.fee / 10000}%`);
    logger.info(`  Tick Range: ${initialPositionDetails.tickLower} to ${initialPositionDetails.tickUpper}`);
    logger.info(`  Current Liquidity: ${initialPositionDetails.liquidity.toString()}`);
    logger.info(`  Current Tick: ${initialPositionDetails.currentTick}`);

    // Step 3: Add liquidity to the position
    logger.info('\n➕ Step 3: Adding liquidity to position...');

    // Use smaller, safer amounts for testing
    let amount0ToAdd: string;
    let amount1ToAdd: string;

    if (initialPositionDetails.token0.isNative) {
      amount0ToAdd = '1000000000000000'; // 0.001 ETH
      logger.info(`Using small ETH amount: 0.001 ETH`);
    } else {
      // For ERC20 tokens, use a small amount based on decimals
      const decimals0 = initialPositionDetails.token0.decimals;
      amount0ToAdd = (10 ** (decimals0 - 3)).toString(); // 0.001 of the token
    }

    // For token1 (likely USDC or similar)
    const decimals1 = initialPositionDetails.token1.decimals;
    if (decimals1 === 6) {
      amount1ToAdd = '1000000'; // 1 USDC
    } else {
      amount1ToAdd = (10 ** (decimals1 - 3)).toString(); // 0.001 of the token
    }

    logger.info(`Amount0 to add: ${amount0ToAdd}`);
    logger.info(`Amount1 to add: ${amount1ToAdd}`);

    logger.info('🔐 Using Permit2 for gasless token approvals');

    const addResult = await addLiquidityToPosition(
      initialPositionDetails,
      amount0ToAdd,
      amount1ToAdd,
      0.05, // 5% slippage tolerance
      true, // use Permit2
    );

    logger.info(`✅ Liquidity added successfully!`);
    logger.info(`Transaction Hash: ${addResult.txHash}`);

    // Step 4: Wait a moment and check updated position
    logger.info('\n🔄 Step 4: Checking updated position...');
    await new Promise((resolve) => setTimeout(resolve, 5000)); // Wait 5 seconds

    const updatedPositionDetails = await getPositionDetails(firstTokenId);
    logger.info(`Updated Liquidity: ${updatedPositionDetails.liquidity.toString()}`);
    logger.info(
      `Liquidity Increase: ${(updatedPositionDetails.liquidity - initialPositionDetails.liquidity).toString()}`,
    );

    // Step 5: Remove the entire position
    logger.info('\n🗑️ Step 5: Removing the entire position...');

    const removeResult = await removePosition(
      updatedPositionDetails,
      0.05, // 5% slippage tolerance
    );

    logger.info(`✅ Position removed successfully!`);
    logger.info(`Transaction Hash: ${removeResult.txHash}`);

    // Step 6: Final verification
    logger.info('\n✨ Step 6: Final verification...');
    logger.info('🎉 Test workflow completed successfully!');

    return {
      initialLiquidity: initialPositionDetails.liquidity.toString(),
      updatedLiquidity: updatedPositionDetails.liquidity.toString(),
      liquidityIncrease: (updatedPositionDetails.liquidity - initialPositionDetails.liquidity).toString(),
      addTxHash: addResult.txHash,
      removeTxHash: removeResult.txHash,
    };
  } catch (error) {
    logger.error('❌ Error in test workflow:', error);
    throw error;
  }
}

// Example usage
export async function runTest() {
  const userAddress = '0x6F0487c61e6CF1B6B00759888E37D8df38aCA4f0' as Address;

  try {
    const result = await testAddAndRemoveWorkflow(userAddress);
    console.log('🏆 Test Results:', result);
  } catch (error) {
    console.error('Test failed:', error);
  }
}

// runTest().then(() => console.log('Test completed!'));

async function completeAddRemove() {
  const tokenId = 212236n;

  // 1. Fetch position details
  const positionDetails = await getPositionDetails(tokenId);
  console.log(`Position: ${positionDetails.token0.symbol}/${positionDetails.token1.symbol}`);

  // 2. Add liquidity
  const addResult = await addLiquidityToPosition(
    positionDetails,
    '1000000000000000', // 0.001 ETH
    '1000000', // 1 USDC
    0.05, // 5% slippage
  );
  console.log(`✅ Added liquidity: ${addResult.txHash}`);

  // 3. Wait and verify
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const updatedPosition = await getPositionDetails(tokenId);

  // 4. Remove 50% of liquidity
  const removeResult = await removePosition(
    updatedPosition,
    0.5, // 50%
    // 0.05, // 5% slippage
    // false, // don't burn token
  );
  console.log(`✅ Removed 50% liquidity: ${removeResult.txHash}`);

  return { addResult, removeResult };
}

completeAddRemove().then((results) => console.log('Add/Remove completed:', results));
