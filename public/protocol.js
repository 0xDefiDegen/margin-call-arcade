const sessions = new Map();

async function post(path, body) {
  const response = await fetch('/api/protocol/native/' + path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'Papertrade request failed.');
  return payload;
}

async function prepare(roundId, action, fields) {
  return (await post('prepare', { roundId, action, ...fields })).order;
}

function submit(roundId, action, signature) {
  return post('submit', { roundId, action, signature });
}

export function hasPapertradeSession(roundId) {
  return roundId ? sessions.has(roundId) : false;
}

export async function authorizePapertrade(roundId, wallet, provider = globalThis.ethereum) {
  if (!provider?.request) throw new Error('Connect a Privy or EVM wallet first.');
  const address = String(wallet || '').toLowerCase();
  const accounts = await provider.request({ method: 'eth_requestAccounts' });
  if (!accounts?.[0] || (address && accounts[0].toLowerCase() !== address)) {
    throw new Error('Select the wallet already linked to the arcade.');
  }
  const activeAddress = accounts[0].toLowerCase();
  const chain = await provider.request({ method: 'eth_chainId' });
  if (Number(chain) !== 999) {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x3e7' }] });
  }
  let session = sessions.get(roundId);
  if (!session) {
    const { createPapertradeSigner } = await import('./protocol-signer.js');
    session = createPapertradeSigner();
    sessions.set(roundId, session);
  }
  const action = 'registerSessionKey';
  const order = await prepare(roundId, action, { sessionKey: session.address });
  const types = {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' }
    ],
    ...order.types
  };
  const signature = await provider.request({
    method: 'eth_signTypedData_v4',
    params: [activeAddress, JSON.stringify({ ...order, types })]
  });
  return submit(roundId, action, signature);
}

export async function openPapertrade(roundId, marginUsd) {
  const session = sessions.get(roundId);
  if (!session) throw new Error('Authorise a Papertrade session key first.');
  const action = 'openPosition';
  const order = await prepare(roundId, action, { marginUsd: String(marginUsd) });
  return submit(roundId, action, await session.sign(order));
}

export async function closePapertrade(roundId, positionId, existingSigner) {
  const signer = existingSigner || sessions.get(roundId);
  if (typeof signer?.sign !== 'function') {
    throw new Error('This tab does not hold the existing session key. Close the position in Papertrade.');
  }
  const action = 'closePositions';
  const order = await prepare(roundId, action, { positionId: String(positionId) });
  return submit(roundId, action, await signer.sign(order));
}
