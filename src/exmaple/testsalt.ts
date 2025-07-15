// const publicClient = getPublicClient();

// // 🎯 シンプルにsaltだけ見つける
// async function findCorrectSalt(): Promise<void> {
//   const tokenId = 207695n;
//   const poolId = '0x04b7dd024db64cfbe325191c818266e4776918cd9eaf021c26949a859e654b16' as `0x${string}`;
//   /* The line `// const owner = CONTRACTS.POSITION_MANAGER as Address;` is currently commented out in
//   the code. It seems like it was an attempt to assign the value of `CONTRACTS.POSITION_MANAGER` to
//   the variable `owner` after casting it as type `Address`. */
//   const owner = CONTRACTS.POSITION_MANAGER as Address;
//   //   const owner = '0x6f0487c61e6cf1b6b00759888e37d8df38aca4f0';
//   const tickLower = -887270;
//   const tickUpper = 887270;

//   console.log(`🔍 SALT FINDER for tokenId: ${tokenId}`);

//   // Salt候補リスト
//   const saltCandidates = [
//     `0x${tokenId.toString(16).padStart(64, '0')}`, // bytes32(tokenId)
//     // keccak256(encodePacked(['uint256'], [tokenId])), // keccak256(tokenId)
//     // keccak256(encodeAbiParameters([{ type: 'uint256' }], [tokenId])), // keccak256(abi.encode(tokenId))
//     // '0x0000000000000000000000000000000000000000000000000000000000000000', // zero
//     // `0x${(tokenId * 2n).toString(16).padStart(64, '0')}`, // tokenId * 2
//     // `0x${(tokenId + 1n).toString(16).padStart(64, '0')}`, // tokenId + 1
//     // keccak256(encodePacked(['string'], [`${tokenId}`])), // keccak256(string(tokenId))
//   ];

//   console.log(`🧪 Testing ${saltCandidates.length} salt candidates...`);

//   for (let i = 0; i < saltCandidates.length; i++) {
//     const salt = saltCandidates[i] as `0x${string}`;

//     console.log(`${i + 1}/${saltCandidates.length} Testing salt: ${salt}`);

//     try {
//       console.log(`🔗 Pool ID: ${poolId}`);
//       console.log(`👤 Owner: ${owner}`);
//       console.log(`📉 Tick Lower: ${tickLower}`);
//       console.log(`📈 Tick Upper: ${tickUpper}`);
//       console.log(`🧂 Salt: ${salt}`);
//       const result = await publicClient.readContract({
//         address: CONTRACTS.STATE_VIEW,
//         abi: STATE_VIEW_ABI,
//         functionName: 'getPositionInfo',
//         args: [poolId, owner, tickLower, tickUpper, salt],
//       });

//       const [liquidity, feeGrowth0, feeGrowth1] = result as [bigint, bigint, bigint];

//       if (liquidity > 0n || feeGrowth0 > 0n || feeGrowth1 > 0n) {
//         console.log(`🎉 FOUND IT! Correct salt: ${salt}`);
//         console.log(`📊 Result: [${liquidity}, ${feeGrowth0}, ${feeGrowth1}]`);

//         // Salt計算方法を特定
//         if (salt === `0x${tokenId.toString(16).padStart(64, '0')}`) {
//           console.log(`✅ Salt method: bytes32(tokenId)`);
//         } else if (salt === keccak256(encodePacked(['uint256'], [tokenId]))) {
//           console.log(`✅ Salt method: keccak256(encodePacked(tokenId))`);
//         } else if (salt === keccak256(encodeAbiParameters([{ type: 'uint256' }], [tokenId]))) {
//           console.log(`✅ Salt method: keccak256(abi.encode(tokenId))`);
//         } else if (salt === '0x0000000000000000000000000000000000000000000000000000000000000000') {
//           console.log(`✅ Salt method: zero salt`);
//         } else {
//           console.log(`✅ Salt method: unknown (${salt})`);
//         }

//         return; // 見つかったら終了
//       } else {
//         console.log(`❌ [0n, 0n, 0n]`);
//       }
//     } catch (error) {
//       console.log(`❌ Error: ${error}`);
//     }
//   }

//   console.log(`💀 None of the salt candidates worked`);
// }

// // さらにシンプル版：イベントログからsaltを直接取得
// async function getSaltFromEvents(): Promise<void> {
//   console.log(`🔍 Getting salt from ModifyLiquidity events...`);

//   try {
//     const events = await publicClient.getLogs({
//       address: CONTRACTS.POOL_MANAGER,
//       event: {
//         type: 'event',
//         name: 'ModifyLiquidity',
//         inputs: [
//           { name: 'id', type: 'bytes32', indexed: true },
//           { name: 'sender', type: 'address', indexed: true },
//           { name: 'tickLower', type: 'int24' },
//           { name: 'tickUpper', type: 'int24' },
//           { name: 'liquidityDelta', type: 'int256' },
//           { name: 'salt', type: 'bytes32' },
//         ],
//       },
//       args: {
//         sender: CONTRACTS.POSITION_MANAGER,
//       },
//       fromBlock: 'earliest',
//       toBlock: 'latest',
//     });

//     console.log(`📋 Found ${events.length} events`);

//     // 最新のいくつかのイベントからsaltパターンを分析
//     for (const event of events.slice(-10)) {
//       const salt = event.args?.salt as `0x${string}`;
//       console.log(`📊 Event salt: ${salt}`);

//       // このsaltでStateViewをテスト
//       if (salt) {
//         await testSalt(salt);
//       }
//     }
//   } catch (error) {
//     console.log(`❌ Event search failed: ${error}`);
//   }
// }

// async function testSalt(salt: `0x${string}`): Promise<void> {
//   const poolId = '0x04b7dd024db64cfbe325191c818266e4776918cd9eaf021c26949a859e654b16' as `0x${string}`;
//   const owner = '0x6f0487c61e6cf1b6b00759888e37d8df38aca4f0' as Address;
//   const tickLower = -887270;
//   const tickUpper = 887270;

//   try {
//     const result = await publicClient.readContract({
//       address: CONTRACTS.STATE_VIEW,
//       abi: STATE_VIEW_ABI,
//       functionName: 'getPositionInfo',
//       args: [poolId, owner, tickLower, tickUpper, salt],
//     });

//     const [liquidity, feeGrowth0, feeGrowth1] = result as [bigint, bigint, bigint];

//     if (liquidity > 0n || feeGrowth0 > 0n || feeGrowth1 > 0n) {
//       console.log(`🎉 WORKING SALT: ${salt}`);
//       console.log(`📊 Result: [${liquidity}, ${feeGrowth0}, ${feeGrowth1}]`);
//     }
//   } catch (error) {
//     // Silent fail for this simple test
//   }
// }

// // 実行
// console.log(`🎯 SIMPLE SALT FINDER`);
// findCorrectSalt()
//   .then(() => getSaltFromEvents())
//   .catch(console.error);

// // 必要なimport
// import { keccak256, encodePacked, encodeAbiParameters, Address } from 'viem';
// import { STATE_VIEW_ABI } from '../abis';
// import { getPublicClient } from '../utils/client';
// import { CONTRACTS } from '../config/config';
