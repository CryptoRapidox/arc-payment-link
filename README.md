# Slip: USDC payment links on Arc

Create a link for a USDC or EURC payment, send it to a client, and let them pay from their own wallet. The app confirms each payment by reading the transaction from the Arc network.

Slip is an independent open-source project. It is not affiliated with Arc or Circle.

> **Status:** early test version. It runs on Arc Testnet by default. A USDC payment between two wallets has been completed and verified there.

## How it works

- **No backend and no custody.** Payments go directly from the payer's wallet to the recipient. The app never holds funds or asks for a private key.
- **The link holds the request.** The recipient, amount, currency, network, and note are all in the URL. Anyone with the link can read them.
- **Payments are checked on chain.** A payment counts only if the token contract logged an exact transfer of the requested amount to the recipient.
- **A link knows when it is paid.** Each link has a random ID. The payment goes through Arc's [Memo contract](https://docs.arc.io/arc/concepts/transaction-memos), which logs a hash of the link's terms next to the transfer. Anyone who opens the link sees "Paid" once a transaction contains both the hash and the exact transfer.
- **History has two sources.** Received payments come from the Arc explorer (or recent blocks on the network if the explorer is down), and the list of created links stays in your browser.

## Limits to know about

- The app stops a second payment when it can see the first one. Two people who pay at the same moment can still both succeed, and a payer can choose to continue when the check is unavailable.
- A transfer sent straight from a wallet, without opening the link, does not mark the link as paid.
- Smart contract wallets such as Safe cannot pay a link, because the Memo contract accepts only regular accounts.
- Links made before link IDs existed still work, but they cannot show that they are paid without a receipt link.
- If the Arc explorer is down, the app may not be able to tell whether a link is already paid, and it says so.
- The note itself is not stored on chain, only a hash that includes it. The full link is needed to match a payment to its note.
- If the Arc explorer is down, the received payments list covers only about the last three hours.
- The received payments list shows ERC-20 transfers, which is how this app pays. Native USDC sends do not appear in it.

## Run it

Requires Node.js 20 or newer and a browser wallet such as Rabby or MetaMask.

```bash
npm install
npm run dev
```

Get test tokens from the [Circle faucet](https://faucet.circle.com), selecting Arc Testnet.

```bash
npm test           # unit tests
npm run typecheck  # type checks
npm run build      # static site in out/
```

The site in `out/` can be hosted on any static host. If it is served from a subfolder, set `NEXT_PUBLIC_BASE_PATH` at build time, for example `/arc-payment-link`.

Every push to `main` is tested and published to GitHub Pages by `.github/workflows/pages.yml`.

## Mainnet

Mainnet moves real money and is off by default. To turn it on, set `NEXT_PUBLIC_ENABLE_MAINNET=true` at build time, and only after a complete test on Arc Testnet.

## License

MIT
