/**
 * 主控台送出交易與讀取鏈上狀態所需的合約 ABI（只含用到的函式）。
 * 依據 foundry/src 與 Backend/src/chain/abis.generated.json；函式簽章改變時兩邊要一起改。
 * 送交易時把 CONTRACT_ERRORS 一併帶入（withErrors），合約的自訂錯誤才能解碼成可讀的原因。
 */
import { parseAbi } from 'viem'

const address = <const N extends string>(name: N) => ({ name, type: 'address' }) as const
const uint = <const N extends string>(name: N) => ({ name, type: 'uint256' }) as const

export const ERC20_ABI = [
  { type: 'function', name: 'DOMAIN_SEPARATOR', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [address('account')], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [address('owner'), address('spender')],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [address('spender'), uint('amount')],
    outputs: [{ type: 'bool' }],
  },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
] as const

export const VAULT_ABI = [
  { type: 'function', name: 'deposit', stateMutability: 'nonpayable', inputs: [uint('amount')], outputs: [] },
  // 代他人入金：USDC 由呼叫者支付，記入 beneficiary 的餘額（替他人入金）
  { type: 'function', name: 'depositFor', stateMutability: 'nonpayable', inputs: [address('beneficiary'), uint('amount')], outputs: [] },
  {
    type: 'function',
    name: 'userWithdraw',
    stateMutability: 'nonpayable',
    inputs: [uint('amount'), uint('deadline'), uint('nonce'), { name: 'signature', type: 'bytes' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'providerWithdraw',
    stateMutability: 'nonpayable',
    inputs: [uint('amount'), uint('deadline'), uint('nonce'), { name: 'signature', type: 'bytes' }],
    outputs: [],
  },
  { type: 'function', name: 'getUSDCAddress', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  // 支出委託：擁有者自己撤銷（Gateway 或代理服務不可用時的退路；撤銷與是否登記無關，已撤銷時重送不會改變 revokedAt）
  {
    type: 'function',
    name: 'revokeMandate',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'm',
        type: 'tuple',
        components: [
          address('owner'),
          address('delegate'),
          uint('maxPerLock'),
          uint('totalCap'),
          { name: 'validAfter', type: 'uint64' },
          { name: 'expiresAt', type: 'uint64' },
          { name: 'registerBy', type: 'uint64' },
          { name: 'salt', type: 'bytes32' },
        ],
      },
    ],
    outputs: [],
  },
  { type: 'function', name: 'getUserBalance', stateMutability: 'view', inputs: [address('user')], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'getAvailableBalance', stateMutability: 'view', inputs: [address('account')], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'getReservedAmount', stateMutability: 'view', inputs: [address('account')], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'isNonceUsed',
    stateMutability: 'view',
    inputs: [address('account'), uint('nonce')],
    outputs: [{ type: 'bool' }],
  },
  { type: 'function', name: 'isPaused', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'isSettled', stateMutability: 'view', inputs: [{ name: 'macaroonId', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'SETTLEMENT_GRACE', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'SELF_SETTLE_WINDOW', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'postSettlement',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'items',
        type: 'tuple[]',
        components: [
          {
            name: 'auth',
            type: 'tuple',
            components: [
              address('user'),
              address('provider'),
              { name: 'macaroonId', type: 'bytes32' },
              uint('maxCap'),
              uint('chainId'),
              uint('expiresAt'),
              uint('nonce'),
            ],
          },
          { name: 'userSig', type: 'bytes' },
          { name: 'lockAttestation', type: 'bytes' },
          {
            name: 'report',
            type: 'tuple',
            components: [{ name: 'macaroonId', type: 'bytes32' }, uint('actualAmount'), uint('reportedAt')],
          },
          { name: 'providerSig', type: 'bytes' },
          { name: 'settlementAttestation', type: 'bytes' },
        ],
      },
    ],
    outputs: [uint('applied'), uint('skipped')],
  },
  {
    type: 'event',
    name: 'SettlementItemApplied',
    inputs: [
      { name: 'macaroonId', type: 'bytes32', indexed: true },
      { name: 'user', type: 'address', indexed: true },
      { name: 'provider', type: 'address', indexed: true },
      uint('amount'),
      uint('fee'),
    ],
  },
  {
    type: 'event',
    name: 'SettlementItemRejected',
    inputs: [
      { name: 'macaroonId', type: 'bytes32', indexed: true },
      { name: 'user', type: 'address', indexed: true },
      { name: 'reason', type: 'uint8' },
    ],
  },
  { type: 'function', name: 'getLastSettledAt', stateMutability: 'view', inputs: [address('provider')], outputs: [{ type: 'uint256' }] },
] as const

export const EXIT_MANAGER_ABI = [
  { type: 'function', name: 'requestExit', stateMutability: 'nonpayable', inputs: [uint('amount')], outputs: [] },
  { type: 'function', name: 'finalizeExit', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'cancelExit', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'getVault', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'getExitWindow', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'getExit',
    stateMutability: 'view',
    inputs: [address('account')],
    outputs: [
      {
        type: 'tuple',
        components: [
          uint('exitId'),
          uint('amount'),
          uint('claimable'),
          uint('requestedAt'),
          uint('claimableAt'),
          { name: 'status', type: 'uint8' },
        ],
      },
    ],
  },
  { type: 'function', name: 'getChallengedTotal', stateMutability: 'view', inputs: [uint('exitId')], outputs: [{ type: 'uint256' }] },
  // ── FIX_PLAN C-1／C-2：挑戰不再扣減 amount；領取 min(amount, 可用餘額 − 未釋放的挑戰上限) ──
  {
    type: 'function',
    name: 'releaseChallenges',
    stateMutability: 'nonpayable',
    inputs: [address('account'), { name: 'macaroonIds', type: 'bytes32[]' }],
    outputs: [{ name: 'released', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'finalizeExitWithRelease',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'macaroonIds', type: 'bytes32[]' }],
    outputs: [],
  },
  { type: 'function', name: 'getOutstandingChallenged', stateMutability: 'view', inputs: [uint('exitId')], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'getChallengedIds', stateMutability: 'view', inputs: [uint('exitId')], outputs: [{ type: 'bytes32[]' }] },
  {
    type: 'function',
    name: 'getChallengeInfo',
    stateMutability: 'view',
    inputs: [uint('exitId'), { name: 'macaroonId', type: 'bytes32' }],
    outputs: [{ type: 'tuple', components: [uint('cap'), { name: 'settleDeadline', type: 'uint64' }] }],
  },
  { type: 'function', name: 'MAX_RELEASE_ITEMS', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  // ── FE-REQ-02：出示尚未結清的圈存授權，挑戰別人的 Exit（任何人可呼叫） ──
  {
    type: 'function',
    name: 'challenge',
    stateMutability: 'nonpayable',
    inputs: [
      address('account'),
      {
        name: 'auths',
        type: 'tuple[]',
        components: [
          address('user'),
          address('provider'),
          { name: 'macaroonId', type: 'bytes32' },
          uint('maxCap'),
          uint('chainId'),
          uint('expiresAt'),
          uint('nonce'),
        ],
      },
      { name: 'userSigs', type: 'bytes[]' },
      { name: 'gatewaySigs', type: 'bytes[]' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'isChallenged',
    stateMutability: 'view',
    inputs: [uint('exitId'), { name: 'macaroonId', type: 'bytes32' }],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'event',
    name: 'ExitChallenged',
    inputs: [
      { name: 'account', type: 'address', indexed: true },
      { name: 'exitId', type: 'uint256', indexed: true },
      { name: 'challengedAmount', type: 'uint256', indexed: false },
      { name: 'remainingClaimable', type: 'uint256', indexed: false },
      { name: 'challenger', type: 'address', indexed: true },
    ],
  },
  {
    type: 'event',
    name: 'ExitChallengeRecorded',
    inputs: [
      { name: 'account', type: 'address', indexed: true },
      { name: 'exitId', type: 'uint256', indexed: true },
      { name: 'macaroonId', type: 'bytes32', indexed: true },
      { name: 'cap', type: 'uint256', indexed: false },
      { name: 'settleDeadline', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'ChallengeReleased',
    inputs: [
      { name: 'account', type: 'address', indexed: true },
      { name: 'exitId', type: 'uint256', indexed: true },
      { name: 'macaroonId', type: 'bytes32', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
] as const

const PROVIDER_INFO = {
  type: 'tuple',
  components: [
    { name: 'endpointUrl', type: 'string' },
    { name: 'pubKey', type: 'bytes' },
    address('stakeToken'),
    uint('stakeAmount'),
    { name: 'isActive', type: 'bool' },
    { name: 'openapiURI', type: 'string' },
    uint('registeredAt'),
    uint('cooldownEnd'),
  ],
} as const

export const REGISTRY_ABI = [
  {
    type: 'function',
    name: 'registerProvider',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'endpointUrl', type: 'string' },
      { name: 'pubKey', type: 'bytes' },
      { name: 'openapiURI', type: 'string' },
      uint('stakeAmount'),
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'updateProvider',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'endpointUrl', type: 'string' }, { name: 'isActive', type: 'bool' }, { name: 'openapiURI', type: 'string' }],
    outputs: [],
  },
  { type: 'function', name: 'initiateUnstake', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'completeUnstake', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'getProvider', stateMutability: 'view', inputs: [address('provider')], outputs: [PROVIDER_INFO] },
  { type: 'function', name: 'isRegistered', stateMutability: 'view', inputs: [address('provider')], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'getMinStake', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'getStakeToken', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'getVault', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'getDisputeContract', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
] as const

export const DISPUTE_ABI = [
  {
    type: 'function',
    name: 'openDispute',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'macaroonId', type: 'bytes32' },
      { name: 'reason', type: 'uint8' },
      uint('disputedAmount'),
      { name: 'evidenceHash', type: 'bytes32' },
    ],
    outputs: [{ name: 'disputeId', type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'submitEvidence',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'disputeId', type: 'bytes32' }, { name: 'evidenceHash', type: 'bytes32' }],
    outputs: [],
  },
  { type: 'function', name: 'autoResolve', stateMutability: 'nonpayable', inputs: [{ name: 'disputeId', type: 'bytes32' }], outputs: [] },
  { type: 'function', name: 'resolveByTimeout', stateMutability: 'nonpayable', inputs: [{ name: 'disputeId', type: 'bytes32' }], outputs: [] },
  { type: 'function', name: 'computeBond', stateMutability: 'pure', inputs: [uint('disputedAmount')], outputs: [{ type: 'uint256' }] },
  // 已因雙簽補償的金額；openDispute 的上限是結算額扣掉它（規格 v3 §6.4）
  { type: 'function', name: 'getCompensated', stateMutability: 'view', inputs: [{ name: 'macaroonId', type: 'bytes32' }], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'getMacaroonDispute',
    stateMutability: 'view',
    inputs: [{ name: 'macaroonId', type: 'bytes32' }],
    outputs: [{ name: 'hasDispute', type: 'bool' }, { name: 'disputeId', type: 'bytes32' }],
  },
  {
    // IDispute.DisputeInfo（欄位順序必須與 foundry/src/interface/IDispute.sol 一致）；Gateway 停機時直接讀鏈
    type: 'function',
    name: 'getDispute',
    stateMutability: 'view',
    inputs: [{ name: 'disputeId', type: 'bytes32' }],
    outputs: [
      {
        name: 'info',
        type: 'tuple',
        components: [
          { name: 'disputeId', type: 'bytes32' },
          { name: 'macaroonId', type: 'bytes32' },
          address('user'),
          address('provider'),
          { name: 'reason', type: 'uint8' },
          { name: 'status', type: 'uint8' },
          uint('disputedAmount'),
          uint('refundAmount'),
          uint('slashAmount'),
          uint('openedAt'),
          uint('evidenceDeadline'),
          uint('resolvedAt'),
          { name: 'userEvidenceHash', type: 'bytes32' },
          { name: 'providerEvidenceHash', type: 'bytes32' },
          uint('bond'),
          uint('paidFromBalance'),
          uint('paidFromStake'),
          uint('unpaid'),
        ],
      },
    ],
  },
  // ── FE-REQ-03：雙簽罰沒（規格 v3 §6.4、D14；任何人可呼叫） ──
  {
    type: 'function',
    name: 'slashEquivocation',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'reportA', type: 'tuple', components: [{ name: 'macaroonId', type: 'bytes32' }, uint('actualAmount'), uint('reportedAt')] },
      { name: 'sigA', type: 'bytes' },
      { name: 'reportB', type: 'tuple', components: [{ name: 'macaroonId', type: 'bytes32' }, uint('actualAmount'), uint('reportedAt')] },
      { name: 'sigB', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'isEquivocationPunished',
    stateMutability: 'view',
    inputs: [{ name: 'macaroonId', type: 'bytes32' }, address('provider')],
    outputs: [{ type: 'bool' }],
  },
  {
    type: 'function',
    name: 'getProvenLowerAmount',
    stateMutability: 'view',
    inputs: [{ name: 'macaroonId', type: 'bytes32' }, address('provider')],
    outputs: [{ name: 'proven', type: 'bool' }, uint('amount')],
  },
  {
    type: 'event',
    name: 'EquivocationSlashed',
    inputs: [
      { name: 'macaroonId', type: 'bytes32', indexed: true },
      { name: 'provider', type: 'address', indexed: true },
      { name: 'slashAmount', type: 'uint256', indexed: false },
      { name: 'compensation', type: 'uint256', indexed: false },
      { name: 'reporter', type: 'address', indexed: true },
    ],
  },
] as const

const AUTH_TUPLE = {
  name: 'auth',
  type: 'tuple',
  components: [
    address('from'),
    uint('amount'),
    uint('validAfter'),
    uint('validBefore'),
    { name: 'v', type: 'uint8' },
    { name: 'r', type: 'bytes32' },
    { name: 's', type: 'bytes32' },
  ],
} as const

export const DEPOSIT_ROUTER_ABI = [
  { type: 'function', name: 'vault', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'usdc', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  // RouterBase.weth（immutable）：Zap 路徑中段唯一允許的代幣，以釘選的 Router 在鏈上讀取，不採信 Gateway 的回報
  { type: 'function', name: 'weth', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  {
    type: 'function',
    name: 'depositNonce',
    stateMutability: 'view',
    inputs: [address('beneficiary'), uint('fee'), address('feeRecipient'), { name: 'salt', type: 'bytes32' }],
    outputs: [{ type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'depositWithAuthorization',
    stateMutability: 'nonpayable',
    inputs: [AUTH_TUPLE, address('beneficiary'), uint('fee'), address('feeRecipient'), { name: 'salt', type: 'bytes32' }],
    outputs: [{ name: 'net', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'zapAndDeposit',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'swaps',
        type: 'tuple[]',
        components: [address('tokenIn'), uint('amountIn'), { name: 'path', type: 'bytes' }],
      },
      uint('minUsdcOut'),
      uint('deadline'),
      address('beneficiary'),
    ],
    outputs: [{ name: 'usdcOut', type: 'uint256' }],
  },
] as const

/** 來源鏈的 SourceRouter（規格 §13.2、§14）：唯讀函式用來在送出前核對，zapAndBurn 由使用者的錢包送出。 */
const BURN_PARAMS_TUPLE = {
  name: 'p',
  type: 'tuple',
  components: [address('beneficiary'), { name: 'salt', type: 'bytes32' }, uint('maxFee'), { name: 'minFinalityThreshold', type: 'uint32' }],
} as const

export const SOURCE_ROUTER_ABI = [
  { type: 'function', name: 'usdc', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'weth', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'tokenMessenger', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'destinationDomain', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint32' }] },
  { type: 'function', name: 'destinationSolver', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  {
    type: 'function',
    name: 'burnNonce',
    stateMutability: 'view',
    inputs: [BURN_PARAMS_TUPLE, uint('fee'), address('feeRecipient')],
    outputs: [{ type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'zapAndBurn',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'swaps',
        type: 'tuple[]',
        components: [address('tokenIn'), uint('amountIn'), { name: 'path', type: 'bytes' }],
      },
      uint('minUsdcOut'),
      uint('deadline'),
      BURN_PARAMS_TUPLE,
    ],
    outputs: [{ name: 'usdcOut', type: 'uint256' }],
  },
] as const

/** 合約自訂錯誤（讓 viem 能解碼 revert 原因；依 foundry/src 的宣告）。 */
export const CONTRACT_ERRORS = parseAbi([
  'error Dispute__AlreadyPunished(bytes32 macaroonId)',
  'error Dispute__AmountExceedsSettled(uint256 requested, uint256 maxDisputable)',
  'error Dispute__ArbitrationPeriodNotPassed(uint256 deadline)',
  'error Dispute__DisputeNotFound(bytes32 disputeId)',
  'error Dispute__DisputeWindowPassed(uint256 postedAt, uint256 deadline)',
  'error Dispute__EvidenceDeadlineNotPassed()',
  'error Dispute__EvidenceDeadlinePassed()',
  'error Dispute__InvalidEvidencePeriod(uint256 period)',
  'error Dispute__InvalidResolution()',
  'error Dispute__InvalidStatus(uint8 current)',
  'error Dispute__MacaroonAlreadyDisputed(bytes32 macaroonId)',
  'error Dispute__NotParticipant(address caller)',
  'error Dispute__NotSettled(bytes32 macaroonId)',
  'error Dispute__NotSettlementProvider(address signer, address provider)',
  'error Dispute__NotSettlementUser(address caller, address user)',
  'error Dispute__ProviderHasNotResponded()',
  'error Dispute__ProviderHasResponded()',
  'error Dispute__ProviderNotRegistered(address provider)',
  'error Dispute__ReportsNotConflicting()',
  'error Dispute__SignerMismatch()',
  'error Dispute__ZeroAddress()',
  'error Dispute__ZeroAmount()',
  'error Dispute__ZeroHash()',
  'error Exit__AmountExceedsBalance(uint256 amount, uint256 available)',
  'error Exit__ArrayLengthMismatch()',
  'error Exit__ChallengePeriodEnded(uint256 claimableAt)',
  'error Exit__ChallengePeriodNotPassed(uint256 claimableAt)',
  'error Exit__DebtResolvesBeforeClaim(bytes32 macaroonId, uint256 settleDeadline, uint256 claimableAt)',
  'error Exit__ExitAlreadyActive(address account)',
  'error Exit__InvalidChallengePeriod(uint256 period)',
  'error Exit__InvalidGatewaySignature(bytes32 macaroonId)',
  'error Exit__InvalidUserSignature(bytes32 macaroonId)',
  'error Exit__NoActiveExit(address account)',
  'error Exit__NotAuthUser(address authUser, address account)',
  'error Exit__NothingToClaim(address account)',
  'error Exit__TooManyItems(uint256 count)',
  'error Exit__WrongChain(uint256 chainId)',
  'error Exit__ZeroAddress()',
  'error Exit__ZeroAmount()',
  'error Registry__AlreadyInCooldown()',
  'error Registry__AlreadyRegistered()',
  'error Registry__CooldownNotFinished(uint256 cooldownEnd)',
  'error Registry__CooldownNotStarted()',
  'error Registry__DisputeWindowOpen(uint256 unlockAt)',
  'error Registry__PendingCompensation(uint256 count)',
  'error Registry__HasActiveDisputes(uint256 count)',
  'error Registry__InCooldown()',
  'error Registry__InvalidBps()',
  'error Registry__InvalidPubKeyLength()',
  'error Registry__NotConfigured()',
  'error Registry__NotRegistered()',
  'error Registry__SlashExceedsLimit(uint256 requested, uint256 maxAllowed)',
  'error Registry__StakeTooLow(uint256 provided, uint256 minimum)',
  'error Registry__UnauthorizedCaller()',
  'error Registry__ZeroAddress()',
  'error Registry__ZeroAmount()',
  'error Router__DeadlinePassed(uint256 deadline)',
  'error Router__EthMismatch(uint256 sent, uint256 required)',
  'error Router__FeeTooHigh(uint256 fee, uint256 amount)',
  'error Router__InsufficientOutput(uint256 usdcOut, uint256 minUsdcOut)',
  'error Router__InvalidPath()',
  'error Router__MaxFeeTooHigh(uint256 maxFee, uint256 amount)',
  'error Router__NoSwaps()',
  'error Router__PartialFill(address tokenIn)',
  'error Router__ZeroAddress()',
  'error Router__ZeroAmount()',
  'error Vault__BondExists(bytes32 disputeId)',
  'error Vault__BondNotFound(bytes32 disputeId)',
  'error Vault__DailyLimitExceeded(uint256 dailyUsed, uint256 limit)',
  'error Vault__EmptyBatch()',
  'error Vault__FeeTooHigh(uint256 bps)',
  'error Vault__InsufficientBalance(uint256 available, uint256 required)',
  'error Vault__InvalidSignature()',
  'error Vault__NonceAlreadyUsed(address account, uint256 nonce)',
  'error Vault__RelayConsentExpired(uint256 requestTimestamp)',
  'error Vault__RelayConsentInvalid()',
  'error Vault__ReserveUnderflow(uint256 reserved, uint256 release)',
  'error Vault__SignatureExpired(uint256 deadline)',
  'error Vault__SignerInUse(address signer)',
  'error Vault__Unauthorized(address caller, bytes32 requiredRole)',
  'error Vault__ZeroAddress()',
  'error Vault__ZeroAmount()',
  'error EnforcedPause()',
])

/** 在函式 ABI 後附上自訂錯誤定義。 */
export function withErrors<const T extends readonly unknown[]>(abi: T) {
  return [...abi, ...CONTRACT_ERRORS] as const
}
