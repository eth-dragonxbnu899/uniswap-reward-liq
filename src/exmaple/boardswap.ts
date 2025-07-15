import { SwapExactIn, SwapExactOut, PoolKey, V4Planner, Actions } from '@uniswap/v4-sdk';
import { Token } from '@uniswap/sdk-core';
import { RoutePlanner, CommandType } from '@uniswap/universal-router-sdk';
import {
  createWalletClient,
  createPublicClient,
  encodeAbiParameters,
  http,
  parseAbi,
  Address,
  Hex,
  zeroAddress,
  formatUnits,
} from 'viem';
import { base } from 'viem/chains';
import { getWalletAccount } from './testCollectFee'; // Import from your existing file
import { ERC20_ABI, V4QUOTER_ABI } from '../abis'; // Import ERC20 ABI

// Updated token definitions with new addresses
const ETH_TOKEN = new Token(8453, '0x0000000000000000000000000000000000000000', 18, 'ETH', 'Ether');
const PHIETH_TOKEN = new Token(8453, '0xEb069649AD88f6E12aB02C7Ee6cecB5475f642c2', 18, 'phiETH', 'phiETH');
const BOARD_TOKEN = new Token(8453, '0xE4BDa44FA5e4dF035a783A90202cCDa07ae71A30', 18, 'BOARD', 'Board');

// Updated pool definitions with new hook addresses
const ETH_PHIETH_POOL: PoolKey = {
  currency0: ETH_TOKEN.address,
  currency1: PHIETH_TOKEN.address,
  fee: 0,
  tickSpacing: 1,
  hooks: '0x35Bb94C3aaa07e9691cCa5bcD43132fcF034A888',
};

const PHIETH_BOARD_POOL: PoolKey = {
  currency0: BOARD_TOKEN.address, // BOARD is currency0
  currency1: PHIETH_TOKEN.address, // phiETH is currency1
  fee: 0,
  tickSpacing: 60,
  hooks: '0x7c4ebb457cf1e8f08a139ac17716d71d9eecafdc',
};

// Universal Router and Permit2 addresses
const UNIVERSAL_ROUTER_ADDRESS = '0x6ff5693b99212da76ad316178a184ab56d299b43';
const PERMIT2_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const QUOTER_ADDRESS = '0x0d5e0f971ed27fbff6c2837bf31316121532048d'; // V4 Quoter on Base (corrected)

// Universal Router ABI
const UR_ABI = [
  {
    name: 'execute',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      { internalType: 'bytes', name: 'commands', type: 'bytes' },
      { internalType: 'bytes[]', name: 'inputs', type: 'bytes[]' },
      { internalType: 'uint256', name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
];

// Helper to create hook data
function createHookData(poolKey: PoolKey): string {
  if (poolKey.hooks === PHIETH_BOARD_POOL.hooks) {
    // BoardHook expects: referrer, proof, leafPart
    return encodeAbiParameters(
      [
        { name: 'referrer', type: 'address' },
        { name: 'proof', type: 'bytes32[]' },
        { name: 'leafPart', type: 'bytes' },
      ],
      ['0x0000000000000000000000000000000000000000', [], '0x'],
    );
  }
  return '0x';
}

// Build swap path for multi-hop swaps
export function buildSwapPath(params: {
  isBuy: boolean;
  phiETH: { token: Address; hooks: Address };
  boardToken: { token: Address; hooks: Address };
  hookData?: {
    referrer?: Address;
    proof?: Hex[];
    leafPart?: Hex;
  };
}) {
  const { isBuy, phiETH, boardToken, hookData } = params;

  // Create hook data for BoardHook
  const boardHookData = encodeAbiParameters(
    [
      { name: 'referrer', type: 'address' },
      { name: 'proof', type: 'bytes32[]' },
      { name: 'leafPart', type: 'bytes' },
    ],
    [hookData?.referrer || zeroAddress, hookData?.proof || [], hookData?.leafPart || '0x'],
  );

  if (isBuy) {
    // ETH -> phiETH -> BOARD
    return [
      {
        intermediateCurrency: phiETH.token,
        fee: 0,
        tickSpacing: 1,
        hooks: phiETH.hooks,
        hookData: '0x',
      },
      {
        intermediateCurrency: boardToken.token,
        fee: 0,
        tickSpacing: 60,
        hooks: boardToken.hooks,
        hookData: boardHookData,
      },
    ];
  } else {
    // BOARD -> phiETH -> ETH
    return [
      {
        intermediateCurrency: phiETH.token,
        fee: 0,
        tickSpacing: 60,
        hooks: boardToken.hooks,
        hookData: boardHookData,
      },
      {
        intermediateCurrency: zeroAddress, // ETH
        fee: 0,
        tickSpacing: 1,
        hooks: phiETH.hooks,
        hookData: '0x',
      },
    ];
  }
}

// Prepare swap arguments for ExactIn
export function prepareSwapArgs(params: {
  phiETH: { token: Address; hooks: Address };
  boardToken: { token: Address; hooks: Address };
  amountIn: bigint;
  amountOutMinimum: bigint;
  isBuy: boolean;
  hookData?: {
    referrer?: Address;
    proof?: Hex[];
    leafPart?: Hex;
  };
}) {
  const { phiETH, boardToken, amountIn, amountOutMinimum, isBuy, hookData } = params;

  const swapConfig: SwapExactIn = {
    currencyIn: isBuy ? zeroAddress : boardToken.token,
    path: buildSwapPath({ isBuy, phiETH, boardToken, hookData }),
    amountIn: amountIn.toString(),
    amountOutMinimum: amountOutMinimum.toString(),
  };

  const v4Planner = new V4Planner();
  v4Planner.addAction(Actions.SWAP_EXACT_IN, [swapConfig]);
  v4Planner.addAction(Actions.SETTLE_ALL, [swapConfig.currencyIn, swapConfig.amountIn]);
  v4Planner.addAction(Actions.TAKE_ALL, [isBuy ? boardToken.token : zeroAddress, swapConfig.amountOutMinimum]);

  const encodedActions = v4Planner.finalize();
  const routePlanner = new RoutePlanner();
  routePlanner.addCommand(CommandType.V4_SWAP, [v4Planner.actions, v4Planner.params]);

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 60 * 5);

  return {
    commands: routePlanner.commands as Hex,
    inputs: [encodedActions] as Hex[],
    deadline,
  };
}

// Prepare swap arguments for ExactOut
export function prepareExactOutSwapArgs(params: {
  phiETH: { token: Address; hooks: Address };
  boardToken: { token: Address; hooks: Address };
  amountOut: bigint;
  amountInMaximum: bigint;
  isBuy: boolean;
  hookData?: {
    referrer?: Address;
    proof?: Hex[];
    leafPart?: Hex;
  };
}) {
  const { phiETH, boardToken, amountOut, amountInMaximum, isBuy, hookData } = params;

  // For ExactOut, we need to reverse the path
  const swapConfig: SwapExactOut = {
    currencyOut: isBuy ? boardToken.token : zeroAddress,
    path: buildSwapPath({ isBuy: !isBuy, phiETH, boardToken, hookData }).reverse(),
    amountOut: amountOut.toString(),
    amountInMaximum: amountInMaximum.toString(),
  };

  const v4Planner = new V4Planner();
  v4Planner.addAction(Actions.SWAP_EXACT_OUT, [swapConfig]);
  v4Planner.addAction(Actions.SETTLE_ALL, [isBuy ? zeroAddress : boardToken.token, swapConfig.amountInMaximum]);
  v4Planner.addAction(Actions.TAKE_ALL, [isBuy ? boardToken.token : zeroAddress, swapConfig.amountOut]);

  const encodedActions = v4Planner.finalize();
  const routePlanner = new RoutePlanner();
  routePlanner.addCommand(CommandType.V4_SWAP, [v4Planner.actions, v4Planner.params]);

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 60 * 5);

  return {
    commands: routePlanner.commands as Hex,
    inputs: [encodedActions] as Hex[],
    deadline,
  };
}

// Sell BOARD tokens for ETH using ExactIn
export async function swapBoardToEthExactIn(
  amountIn: bigint,
  minAmountOut: bigint = BigInt(0),
  expectedAmountOut?: bigint, // Add this parameter
) {
  const account = getWalletAccount();
  const walletClient = createWalletClient({
    account,
    chain: base,
    transport: http(),
  });

  const publicClient = createPublicClient({
    chain: base,
    transport: http(),
  });

  // Step 1: Record ETH balance BEFORE the swap
  const ethBalanceBefore = await publicClient.getBalance({
    address: account.address,
  });
  console.log(`ETH balance before: ${formatUnits(ethBalanceBefore, 18)} ETH`);

  // Step 2: Check BOARD balance
  const boardBalance = (await publicClient.readContract({
    address: BOARD_TOKEN.address,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [account.address],
  })) as bigint;

  if (boardBalance < amountIn) {
    throw new Error(`Insufficient BOARD balance. Have: ${boardBalance}, Need: ${amountIn}`);
  }
  console.log(`BOARD balance: ${boardBalance.toString()} (${Number(boardBalance) / 10 ** 18} BOARD)`);

  // Step 3: Approve BOARD to Permit2
  const currentAllowance = (await publicClient.readContract({
    address: BOARD_TOKEN.address,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [account.address, PERMIT2_ADDRESS],
  })) as bigint;

  if (currentAllowance < amountIn) {
    console.log('Approving BOARD to Permit2...');
    const approveTx = await walletClient.writeContract({
      address: BOARD_TOKEN.address,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [PERMIT2_ADDRESS, BigInt(2) ** BigInt(256) - BigInt(1)],
      gas: BigInt(100000),
    });
    console.log(`Approval tx: ${approveTx}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  } else {
    console.log('BOARD already approved to Permit2');
  }

  // Step 4: Approve Universal Router on Permit2
  const MAX_UINT160 = BigInt(2) ** BigInt(160) - BigInt(1);
  const expiration = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30; // 30 days

  console.log('Approving Universal Router on Permit2...');
  const PERMIT2_ABI = parseAbi([
    'function approve(address token, address spender, uint160 amount, uint48 expiration) external',
  ]);

  const permit2Tx = await walletClient.writeContract({
    address: PERMIT2_ADDRESS,
    abi: PERMIT2_ABI,
    functionName: 'approve',
    args: [BOARD_TOKEN.address, UNIVERSAL_ROUTER_ADDRESS, MAX_UINT160, expiration],
    gas: BigInt(100000),
  });
  console.log(`Permit2 approval tx: ${permit2Tx}`);
  await new Promise((resolve) => setTimeout(resolve, 5000));

  // Step 5: Execute the swap
  const swapParams = prepareSwapArgs({
    phiETH: { token: PHIETH_TOKEN.address as Address, hooks: ETH_PHIETH_POOL.hooks as Address },
    boardToken: { token: BOARD_TOKEN.address as Address, hooks: PHIETH_BOARD_POOL.hooks as Address },
    amountIn,
    amountOutMinimum: minAmountOut,
    isBuy: false, // Selling BOARD
    hookData: {
      referrer: zeroAddress,
      proof: [],
      leafPart: '0x' as Hex,
    },
  });

  console.log('Swap configuration:', {
    amountIn: amountIn.toString(),
    amountOutMinimum: minAmountOut.toString(),
    deadline: swapParams.deadline.toString(),
  });

  console.log('Executing swap: BOARD -> phiETH -> ETH');
  const txHash = await walletClient.writeContract({
    address: UNIVERSAL_ROUTER_ADDRESS,
    abi: UR_ABI,
    functionName: 'execute',
    args: [swapParams.commands, swapParams.inputs, swapParams.deadline],
    value: BigInt(0), // No ETH value needed when selling BOARD
    gas: BigInt(3000000),
  });

  console.log(`✅ Transaction hash: ${txHash}`);
  console.log(`View on Basescan: https://basescan.org/tx/${txHash}`);

  // Wait for transaction to be mined
  console.log('Waiting for transaction confirmation...');
  const receipt = await publicClient.waitForTransactionReceipt({
    hash: txHash,
    confirmations: 1,
  });

  if (receipt.status === 'success') {
    // Get ETH balance after the swap
    const ethBalanceAfter = await publicClient.getBalance({
      address: account.address,
    });

    // Calculate actual amount received considering gas
    const gasUsed = receipt.gasUsed * receipt.effectiveGasPrice;
    const actualAmountOut = ethBalanceAfter - ethBalanceBefore + gasUsed;

    console.log(`\n📊 Swap Results:`);
    console.log(`ETH balance after: ${formatUnits(ethBalanceAfter, 18)} ETH`);
    console.log(`Gas used: ${formatUnits(gasUsed, 18)} ETH`);
    console.log(`Actual ETH received: ${formatUnits(actualAmountOut, 18)} ETH`);

    // Compare with quote if expectedAmountOut is provided
    if (expectedAmountOut && expectedAmountOut > BigInt(0)) {
      const difference = actualAmountOut - expectedAmountOut;
      const percentageDiff = (Number(difference) * 100) / Number(expectedAmountOut);

      console.log(`\n🔍 Quote vs Actual Comparison:`);
      console.log(`Expected (Quote): ${formatUnits(expectedAmountOut, 18)} ETH`);
      console.log(`Actual received: ${formatUnits(actualAmountOut, 18)} ETH`);
      console.log(
        `Difference: ${formatUnits(difference > 0 ? difference : -difference, 18)} ETH (${
          percentageDiff > 0 ? '+' : ''
        }${percentageDiff.toFixed(2)}%)`,
      );

      if (Math.abs(percentageDiff) > 1) {
        console.log(`⚠️  ${Math.abs(percentageDiff) > 5 ? 'Significant' : 'Notable'} slippage detected!`);
      } else {
        console.log(`✅ Quote was accurate (within 1%)`);
      }
    }
  } else {
    console.log('❌ Transaction failed');
  }

  return txHash;
}

// Buy BOARD tokens with ETH using ExactIn
export async function swapEthToBoardExactIn(amountIn: bigint, minAmountOut: bigint = BigInt(0)) {
  const account = getWalletAccount();
  const walletClient = createWalletClient({
    account,
    chain: base,
    transport: http(),
  });

  const publicClient = createPublicClient({
    chain: base,
    transport: http(),
  });

  console.log('=== ETH -> phiETH -> BOARD (Exact In) ===');

  // 実行前のBOARD残高を記録
  const boardBalanceBefore = (await publicClient.readContract({
    address: BOARD_TOKEN.address,
    abi: ERC20_ABI,
    functionName: 'balanceOf',
    args: [account.address],
  })) as bigint;
  console.log(`BOARD balance before: ${formatUnits(boardBalanceBefore, 18)} BOARD`);

  const swapParams = prepareSwapArgs({
    phiETH: { token: PHIETH_TOKEN.address as Address, hooks: ETH_PHIETH_POOL.hooks as Address },
    boardToken: { token: BOARD_TOKEN.address as Address, hooks: PHIETH_BOARD_POOL.hooks as Address },
    amountIn,
    amountOutMinimum: minAmountOut,
    isBuy: true, // Buying BOARD
    hookData: {
      referrer: zeroAddress,
      proof: [],
      leafPart: '0x' as Hex,
    },
  });

  console.log('Swap configuration:', {
    amountIn: amountIn.toString(),
    amountOutMinimum: minAmountOut.toString(),
    deadline: swapParams.deadline.toString(),
  });

  console.log('Executing swap: ETH -> phiETH -> BOARD');
  const txHash = await walletClient.writeContract({
    address: UNIVERSAL_ROUTER_ADDRESS,
    abi: UR_ABI,
    functionName: 'execute',
    args: [swapParams.commands, swapParams.inputs, swapParams.deadline],
    value: amountIn, // Send ETH value
    gas: BigInt(1500000),
  });

  console.log(`✅ Transaction hash: ${txHash}`);
  console.log(`View on Basescan: https://basescan.org/tx/${txHash}`);

  // Wait for transaction to be mined
  console.log('Waiting for transaction confirmation...');
  const receipt = await publicClient.waitForTransactionReceipt({
    hash: txHash,
    confirmations: 1,
  });

  if (receipt.status === 'success') {
    // 実行後のBOARD残高を確認
    const boardBalanceAfter = (await publicClient.readContract({
      address: BOARD_TOKEN.address,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [account.address],
    })) as bigint;

    const actualBoardReceived = boardBalanceAfter - boardBalanceBefore;

    console.log(`\n📊 Swap Results:`);
    console.log(`BOARD balance after: ${formatUnits(boardBalanceAfter, 18)} BOARD`);
    console.log(`Actual BOARD received: ${formatUnits(actualBoardReceived, 18)} BOARD`);

    // 実際のレートを計算
    if (actualBoardReceived > BigInt(0)) {
      const actualRate = (actualBoardReceived * BigInt(10 ** 18)) / amountIn;
      console.log(`Actual rate: 1 ETH = ${formatUnits(actualRate, 18)} BOARD`);
    }
  } else {
    console.log('❌ Transaction failed');
  }

  return txHash;
}

// Type definition for quote result
type QuoteResult = {
  amountIn: bigint;
  amountOut: bigint | null;
  gasEstimate: bigint | null;
};

// Get quote for selling BOARD tokens
export async function getQuoteForBoardSale(): Promise<QuoteResult | null> {
  console.log('=== Getting Quote for BOARD -> ETH ===');

  const account = getWalletAccount();
  const publicClient = createPublicClient({
    chain: base,
    transport: http(),
  });

  try {
    // Get BOARD balance
    const boardBalance = (await publicClient.readContract({
      address: BOARD_TOKEN.address,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [account.address],
    })) as bigint;

    console.log(`BOARD balance: ${formatUnits(boardBalance, 18)} BOARD`);

    if (boardBalance === BigInt(0)) {
      console.log('No BOARD tokens to quote');
      return null;
    }

    console.log('Getting quote from V4 Quoter...');

    try {
      // For multi-hop, we can use quoteExactInput which handles the entire path
      const path = [
        {
          intermediateCurrency: PHIETH_TOKEN.address,
          fee: PHIETH_BOARD_POOL.fee,
          tickSpacing: PHIETH_BOARD_POOL.tickSpacing,
          hooks: PHIETH_BOARD_POOL.hooks,
          hookData: createHookData(PHIETH_BOARD_POOL),
        },
        {
          intermediateCurrency: ETH_TOKEN.address,
          fee: ETH_PHIETH_POOL.fee,
          tickSpacing: ETH_PHIETH_POOL.tickSpacing,
          hooks: ETH_PHIETH_POOL.hooks,
          hookData: '0x',
        },
      ];

      const params = {
        exactCurrency: BOARD_TOKEN.address,
        path: path,
        exactAmount: boardBalance,
      };

      console.log('Calling quoteExactInput for multi-hop...');
      const { result } = await publicClient.simulateContract({
        address: QUOTER_ADDRESS,
        abi: V4QUOTER_ABI,
        functionName: 'quoteExactInput',
        args: [params],
      });

      const [amountOut, gasEstimate] = result as [bigint, bigint];

      console.log(`\nQuote Results:`);
      console.log(`Input: ${formatUnits(boardBalance, 18)} BOARD`);
      console.log(`Expected Output: ${formatUnits(amountOut, 18)} ETH`);
      console.log(`Gas Estimate: ${gasEstimate.toString()}`);

      // Calculate price per BOARD
      if (boardBalance > BigInt(0)) {
        const pricePerBoard = (amountOut * BigInt(10 ** 18)) / boardBalance;
        console.log(`\n💰 1 BOARD = ${formatUnits(pricePerBoard, 18)} ETH`);
        console.log(`(1つのBOARDトークンを売ると${formatUnits(pricePerBoard, 18)} ETH得られます)`);

        // 逆の計算も表示（1 ETHで何BOARD買えるか）
        if (amountOut > BigInt(0)) {
          const boardPerEth = (boardBalance * BigInt(10 ** 18)) / amountOut;
          console.log(`📊 1 ETH = ${formatUnits(boardPerEth, 18)} BOARD`);
          console.log(`(1 ETHで${formatUnits(boardPerEth, 18)} BOARD買えます)`);
        }
      }

      return {
        amountIn: boardBalance,
        amountOut: amountOut,
        gasEstimate: gasEstimate,
      } as QuoteResult;
    } catch (quoteError) {
      console.log('Multi-hop quote failed, trying individual quotes...');

      // Fallback: Try quoting each hop separately
      try {
        // First hop: BOARD -> phiETH
        const params1 = {
          poolKey: {
            currency0: BOARD_TOKEN.address,
            currency1: PHIETH_TOKEN.address,
            fee: PHIETH_BOARD_POOL.fee,
            tickSpacing: PHIETH_BOARD_POOL.tickSpacing,
            hooks: PHIETH_BOARD_POOL.hooks,
          },
          zeroForOne: true, // BOARD -> phiETH
          exactAmount: boardBalance,
          hookData: createHookData(PHIETH_BOARD_POOL),
        };

        const { result: result1 } = await publicClient.simulateContract({
          address: QUOTER_ADDRESS,
          abi: V4QUOTER_ABI,
          functionName: 'quoteExactInputSingle',
          args: [params1],
        });

        const [phiEthOutput, gasEstimate1] = result1 as [bigint, bigint];
        console.log(`Hop 1 output: ${formatUnits(phiEthOutput, 18)} phiETH`);

        // Second hop: phiETH -> ETH
        const params2 = {
          poolKey: {
            currency0: ETH_TOKEN.address,
            currency1: PHIETH_TOKEN.address,
            fee: ETH_PHIETH_POOL.fee,
            tickSpacing: ETH_PHIETH_POOL.tickSpacing,
            hooks: ETH_PHIETH_POOL.hooks,
          },
          zeroForOne: false, // phiETH -> ETH (reverse)
          exactAmount: phiEthOutput,
          hookData: '0x',
        };

        const { result: result2 } = await publicClient.simulateContract({
          address: QUOTER_ADDRESS,
          abi: V4QUOTER_ABI,
          functionName: 'quoteExactInputSingle',
          args: [params2],
        });

        const [ethOutput, gasEstimate2] = result2 as [bigint, bigint];

        console.log(`\nQuote Results (via single hops):`);
        console.log(`Input: ${formatUnits(boardBalance, 18)} BOARD`);
        console.log(`Expected Output: ${formatUnits(ethOutput, 18)} ETH`);
        console.log(`Total Gas Estimate: ${(gasEstimate1 + gasEstimate2).toString()}`);

        // Calculate price per BOARD
        if (boardBalance > BigInt(0)) {
          const pricePerBoard = (ethOutput * BigInt(10 ** 18)) / boardBalance;
          console.log(`\n💰 1 BOARD = ${formatUnits(pricePerBoard, 18)} ETH`);
          console.log(`(1つのBOARDトークンを売ると${formatUnits(pricePerBoard, 18)} ETH得られます)`);

          // 逆の計算も表示（1 ETHで何BOARD買えるか）
          if (ethOutput > BigInt(0)) {
            const boardPerEth = (boardBalance * BigInt(10 ** 18)) / ethOutput;
            console.log(`📊 1 ETH = ${formatUnits(boardPerEth, 18)} BOARD`);
            console.log(`(1 ETHで${formatUnits(boardPerEth, 18)} BOARD買えます)`);
          }
        }

        return {
          amountIn: boardBalance,
          amountOut: ethOutput,
          gasEstimate: gasEstimate1 + gasEstimate2,
        } as QuoteResult;
      } catch (singleHopError) {
        console.log('Quote failed:', singleHopError);
        console.log('This might be due to:');
        console.log('- Pool not initialized');
        console.log('- Insufficient liquidity');
        console.log('- Incorrect pool parameters');

        return {
          amountIn: boardBalance,
          amountOut: null,
          gasEstimate: null,
        } as QuoteResult;
      }
    }
  } catch (error) {
    console.error('Failed to get balance:', error);
    return null;
  }
}

// Execute all swaps with proper error handling
async function executeAllSwaps() {
  try {
    // First: Get quote for current BOARD balance
    console.log('Getting initial quote for BOARD balance...');
    await getQuoteForBoardSale();

    console.log('\n' + '='.repeat(50) + '\n');

    // Buy BOARD with ETH
    console.log('Starting buy swap: ETH -> phiETH -> BOARD');
    const ethAmount = BigInt(0.00001 * 10 ** 18); // 0.00001 ETH
    await swapEthToBoardExactIn(ethAmount);

    console.log('\nWaiting 10 seconds before sell...');
    await new Promise((resolve) => setTimeout(resolve, 10000));

    // Get updated quote after buying
    console.log('\nGetting updated quote after purchase...');
    const quoteResult = await getQuoteForBoardSale();

    if (quoteResult && quoteResult.amountIn > BigInt(0)) {
      console.log('\n' + '='.repeat(50) + '\n');

      // Sell some BOARD for ETH
      console.log('Starting sell swap: BOARD -> phiETH -> ETH');
      const boardAmount = BigInt(0.000001 * 10 ** 18); // 0.000001 BOARD

      // Make sure we have enough BOARD
      if (quoteResult.amountIn >= boardAmount) {
        // Quoteに基づいて期待される出力を計算
        let expectedOutput: bigint | undefined;
        if (quoteResult.amountOut) {
          // 比率に基づいて期待値を計算
          expectedOutput = (quoteResult.amountOut * boardAmount) / quoteResult.amountIn;
          console.log(
            `Expected output for ${formatUnits(boardAmount, 18)} BOARD: ${formatUnits(expectedOutput, 18)} ETH`,
          );
        }

        await swapBoardToEthExactIn(boardAmount, BigInt(0), expectedOutput);
      } else {
        console.log(
          `Insufficient BOARD balance. Have: ${formatUnits(quoteResult.amountIn, 18)}, Need: ${formatUnits(
            boardAmount,
            18,
          )}`,
        );
      }
    }

    console.log('\n✅ All operations completed successfully!');
  } catch (error) {
    console.error('❌ Operation failed:', error);

    if (error instanceof Error && error.message.includes('checkPoolInitialized')) {
      console.error('\n⚠️  Pool initialization error detected!');
      console.error('This usually means:');
      console.error('1. The pool does not exist');
      console.error('2. Wrong pool parameters are being used');
      console.error('3. The path construction is incorrect');
    }
  }
}

// Run the swaps
executeAllSwaps();
