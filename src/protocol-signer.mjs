import { Wallet, getBytes, isHexString, toUtf8Bytes } from 'ethers';

const PRIVY_STORAGE_KEY = 'mca_privy_meta_v1';
const isolatedSigners = new Map();

// The wallet signer is generated and used only in the browser closure.
// Neither mnemonic phrases nor raw signing keys are ever persisted to DOM storage.
export function createPapertradeSigner() {
  const wallet = Wallet.createRandom();
  return {
    address: wallet.address.toLowerCase(),
    sign: ({ domain, types, message }) => wallet.signTypedData(domain, types, message)
  };
}

function getOrCreateIsolatedSigner(email = '', appId = null) {
  const label = String(email || '').trim().toLowerCase();
  const cleanEmail = label || 'session';
  if (isolatedSigners.has(cleanEmail)) {
    return isolatedSigners.get(cleanEmail);
  }
  const wallet = Wallet.createRandom();
  const publicMeta = {
    address: wallet.address.toLowerCase(),
    email: label || null,
    privyUserId: null,
    appId: appId || null,
    createdAt: Date.now()
  };
  let store = {};
  try {
    store = JSON.parse(sessionStorage.getItem(PRIVY_STORAGE_KEY) || '{}') || {};
  } catch {
    store = {};
  }
  // Store only public metadata (never seed phrases or signing keys).
  store.activeEmail = cleanEmail;
  store.publicProfile = publicMeta;
  try {
    sessionStorage.setItem(PRIVY_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota errors in private browsing mode.
  }
  const entry = { wallet, record: publicMeta };
  isolatedSigners.set(cleanEmail, entry);
  return entry;
}

export function getPrivyEmbeddedSession() {
  try {
    const store = JSON.parse(sessionStorage.getItem(PRIVY_STORAGE_KEY) || '{}') || {};
    const active = store.activeEmail && isolatedSigners.get(store.activeEmail)?.record;
    if (!active) return null;
    return {
      address: active.address,
      email: active.email,
      privyUserId: active.privyUserId,
      providerType: 'session-ephemeral'
    };
  } catch {
    return null;
  }
}

export function createPrivyEmbeddedProvider({ email = '', appId = null, chainId = 999, rpcUrl = 'https://rpc.hyperliquid.xyz/evm' } = {}) {
  // If production Privy SDK injected an isolated cross-origin iframe provider, delegate to it.
  if (globalThis.privyEmbeddedProvider && typeof globalThis.privyEmbeddedProvider.request === 'function') {
    return globalThis.privyEmbeddedProvider;
  }
  // Without the Privy SDK this is NOT a Privy wallet. It is a temporary key held only in this
  // tab's memory and discarded on reload, so it must never hold funds or receive a prize.
  const { wallet, record } = getOrCreateIsolatedSigner(email, appId);
  let activeChainHex = '0x' + Number(chainId || 999).toString(16);

  return Object.freeze({
    isPrivy: false,
    isPrivyEmbedded: false,
    isEphemeral: true,
    address: wallet.address.toLowerCase(),
    email: record.email,
    privyUserId: null,
    providerType: 'session-ephemeral',
    async request({ method, params = [] } = {}) {
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts':
          return [wallet.address];
        case 'eth_chainId':
          return activeChainHex;
        case 'net_version':
          return String(parseInt(activeChainHex, 16));
        case 'wallet_switchEthereumChain': {
          const target = params?.[0]?.chainId;
          if (target) activeChainHex = String(target).toLowerCase();
          return null;
        }
        case 'personal_sign': {
          const rawMessage = params[0];
          const bytes = isHexString(rawMessage) ? getBytes(rawMessage) : toUtf8Bytes(String(rawMessage ?? ''));
          return await wallet.signMessage(bytes);
        }
        case 'eth_sign': {
          const rawMessage = params[1];
          const bytes = isHexString(rawMessage) ? getBytes(rawMessage) : toUtf8Bytes(String(rawMessage ?? ''));
          return await wallet.signMessage(bytes);
        }
        case 'eth_signTypedData':
        case 'eth_signTypedData_v4': {
          const raw = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
          const { domain = {}, types = {}, message = {} } = raw || {};
          const cleanTypes = { ...types };
          delete cleanTypes.EIP712Domain;
          return await wallet.signTypedData(domain, cleanTypes, message);
        }
        case 'eth_sendTransaction':
          // Never invite deposits: this key is lost when the tab closes, and so is anything sent to it.
          throw new Error('This temporary session wallet cannot send transactions or hold funds. Do not send funds to it: its key is discarded when this tab closes. Link a browser wallet for anything involving real funds.');
        case 'eth_getTransactionReceipt': {
          const response = await fetch(rpcUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params })
          });
          const body = await response.json();
          return body?.result ?? null;
        }
        default:
          throw new Error('Unsupported Privy embedded provider method: ' + method);
      }
    }
  });
}
