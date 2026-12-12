// Talks to Solana from the browser: finds wallets through the Wallet Standard, asks one to sign
// and send a memo transaction, and reads a memo back from an RPC node. No SDK is loaded.
import { MEMO_PROGRAM, base58Decode, base58Encode, buildMemoTransaction } from './receipt.mjs';

export const NETWORKS = {
  devnet: { label: 'Devnet', rpc: 'https://api.devnet.solana.com', chain: 'solana:devnet', explorer: '?cluster=devnet' },
  // The foundation's mainnet endpoint refuses calls from web pages, so a public node is used.
  mainnet: { label: 'Mainnet', rpc: 'https://solana-rpc.publicnode.com', chain: 'solana:mainnet', explorer: '' },
};

export const explorerUrl = (net, signature) => `https://explorer.solana.com/tx/${signature}${NETWORKS[net].explorer}`;

/** Calls `onChange(wallets)` now and again whenever a wallet that can send on Solana registers. */
export function watchWallets(onChange) {
  const wallets = [];
  const usable = (w) => w?.features?.['standard:connect'] && w.features['solana:signAndSendTransaction'];
  const api = Object.freeze({
    register(...added) {
      for (const w of added) if (usable(w) && !wallets.includes(w)) wallets.push(w);
      onChange([...wallets]);
      return () => {};
    },
  });
  window.addEventListener('wallet-standard:register-wallet', (event) => event.detail(api));
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));
  onChange([...wallets]);
}

export async function rpc(net, method, params) {
  let res;
  try {
    res = await fetch(NETWORKS[net].rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  } catch {
    throw new Error(`The ${NETWORKS[net].label} RPC node could not be reached.`);
  }
  if (!res.ok) throw new Error(`The ${NETWORKS[net].label} RPC node answered HTTP ${res.status}.`);
  const body = await res.json();
  if (body.error) throw new Error(`Solana RPC: ${body.error.message}`);
  return body.result;
}

/** Ask the wallet to sign and send one memo. Returns the transaction signature. */
export async function stamp(wallet, net, memo) {
  const { accounts } = await wallet.features['standard:connect'].connect();
  const chain = NETWORKS[net].chain;
  const account = accounts.find((a) => a.chains?.includes(chain)) ?? accounts[0];
  if (!account) throw new Error('The wallet did not share an account.');
  const { value } = await rpc(net, 'getLatestBlockhash', [{ commitment: 'finalized' }]);
  const transaction = buildMemoTransaction({ payer: account.publicKey, blockhash: value.blockhash, memo });
  const [sent] = await wallet.features['solana:signAndSendTransaction'].signAndSendTransaction({ account, transaction, chain });
  return { signature: base58Encode(sent.signature), signer: account.address };
}

export function isSignature(text) {
  try { return base58Decode(text).length === 64; } catch { return false; }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read the memo of a transaction. A transaction that was just sent can take a few seconds to
 * show up, so this asks again a few times before giving up.
 */
export async function readMemo(net, signature, { tries = 6, waitMs = 2500 } = {}) {
  for (let i = 0; i < tries; i++) {
    const ask = (version) => rpc(net, 'getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: version }]);
    // Receipts are legacy transactions. Newer versions are asked for too, so that pasting some
    // other transaction gets a clear answer; a node that does not know version 1 gets asked again.
    const tx = await ask(1).catch(() => ask(0));
    if (tx) {
      if (tx.meta?.err) throw new Error('That transaction failed on chain, so it records nothing.');
      const message = tx.transaction.message;
      const memo = message.instructions.find((ix) => ix.programId === MEMO_PROGRAM && typeof ix.parsed === 'string');
      return {
        memo: memo ? memo.parsed : null,
        signer: message.accountKeys[0]?.pubkey ?? null,
        blockTime: tx.blockTime ?? null,
        slot: tx.slot,
      };
    }
    if (i < tries - 1) await pause(waitMs);
  }
  throw new Error(`No such transaction on ${NETWORKS[net].label}. Check the network, or wait a moment if it was just sent.`);
}
