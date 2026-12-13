# Token gift (in-mint co-seal)

**Status: SIGNET-DRAFT.** Gated to test networks. Not on mainnet.

A launchpad collection can co-seal an allocation of an existing RGB20 token onto every NFT it
mints, in the **same transaction** as the mint. One claim, one network fee: the claimer receives
the NFT and a fixed per-NFT amount of the token together, and the token lands on the NFT's own
output (so it travels with the NFT's seal).

This is built on the co-signed-sale path (`presign_sale`): the launchpad's input is a
pre-signed "gift coin" that already holds exactly `perNft` of the token, and the mint spends it.

## Transaction layout

A gift claim's transaction (surcharge 330 sats):

| vout | what | sats |
|---|---|---|
| in 0 | claimer's funding coin | |
| in 1 | escrow's pre-signed gift coin (SIGHASH_SINGLE\|ANYONECANPAY) | |
| out 0 | OP_RETURN, the RGB commitment for the gift transfer | 0 |
| out 1 | gift coin's sats back to the escrow (its pre-signed payout) | coin + 330 |
| out 2 | **the NFT's seal: the UDA genesis AND `perNft` of the token** | 330 |
| out 3 | mint price to the launchpad | price |
| out 4 | change back to the claimer | |

The UDA genesis is adopted locally (it needs no on-chain commitment); the token on out 2 is a
real transfer the claimer accepts.

## Wallet side (`src/rgb/LiteWallet.mjs`)

- `mintClaimGift(...)` builds the mint on the pre-signed gift template:
  - `presignedBuyPsbt(g.claimPsbt, inputs, sealScript, …)` assembles the tx on the template,
    then the price (out 3) and change are appended (SIGHASH_SINGLE covers only in 1 / out 1).
  - a **witness receive** is staged for the token at out 2 (`onchainReceive`, witness), and its
    `sealScript = witnessSealScript(rr.invoice)` is the seal the token lands on.
  - the NFT's UDA is minted onto out 2 with `udaGenesisFor(txid, 2)`.
  - the launchpad co-signs the gift coin; `checkCosignedPartial` refuses a tx that broke the
    pre-signed output.
  - the offer is stored with `giftRecipientId`, **`giftInvoice`** (the receive's invoice) and
    `giftAccept` (the escrow's consignment + templateTxid + sealScript).
- Accept (in `instantPost`, the `e.mint` branch): the NFT's UDA is adopted, then the token is
  taken in **exactly like a bought instant listing**:
  1. `completePresignedConsignment(giftAccept.consignment, templateTxid, <claim tx hex>)`
  2. `expectPurchases([… , giftRecipientId])` so the engine matches the pre-signed seal without a
     derived blinding
  3. `postOwnV1({ invoice: giftInvoice, recipientId: giftRecipientId, completed })` posts the
     transfer to the wallet's own gift invoice
  4. a refresh takes it in; it shows **Received / Waiting for a block**, then settles on
     confirmation.

  The recovery helpers (`recoverWitnessPurchase`, `reopenPresignedReceive`) do **not** credit a
  co-sealed token: use the `postOwnV1` path above, which is the same one a normal instant purchase
  uses.

### Transport scheme fix (`src/rgb/rgbFetch.mjs`)

The RGB engine stores transfer-server endpoints as `rpc(s)://…` (its `RgbTransport` form).
Native rgb-lib rewrites that to `http(s)://` before the network call; the wasm build leaked the
raw scheme to the browser's `fetch`, which rejects `rpcs` ("URL scheme rpcs is not supported") and
every proxy post/GET failed silently. `rgbFetch.send` now rewrites the scheme (`httpUrl`) for the
actual `fetch`, while still reporting the original `rpc(s)` url back to the engine.

## Escrow side (`rgb-escrow`: `drops.mjs`, `server.mjs`, `engine*.mjs`)

- `setGift` (`POST /api/admin/nft/gift`) sets a collection's gift: `{ assetId, perNft, cap, select }`.
  The gift path stays off unless the collection has a gift **and** the engine can stock gift coins
  (`canGiftStock`). Changing the token or `perNft` clears the stocked-coin pool (restock after).
- `giftStock` (`POST /api/admin/nft/gift/stock`, `{ slug, count }`) always pins fresh witness
  outputs holding `perNft` each, then pre-signs them (`presignSale` at min-conf 0). Returns
  `{ slug, stocked, pool, free }`.
- `mintClaimNow` serves a gift claim only when a gift is set, the engine can stock, a free
  gift-eligible NFT exists, and a stocked gift coin is free; otherwise a plain claim, byte-for-byte
  as before. A claim is all-gift or all-plain.

### Operator: re-stock the gift pool

Admin routes use `Authorization: Bearer <token>` and are local-only unless `ADMIN_REMOTE=yes`.
The engine's stash can hold stale allocations on spent outputs, which make `giftStock` fail with
`Error from bdk adding UTXOs: UTXO not found … for txid: <x> with vout: <v>`. This drain loop
clears each one and retries until it stocks:

```sh
cd /opt/masked/rgb-escrow
TOK=$(cat data-signet/admin-token)
for i in $(seq 1 50); do
  R=$(curl -s -XPOST localhost:8792/api/admin/nft/gift/stock \
    -H "authorization: Bearer $TOK" -H 'content-type: application/json' \
    -d '{"slug":"<slug>","count":1}')
  if echo "$R" | grep -q '"stocked"'; then echo "STOCKED: $R"; break; fi
  TX=$(echo "$R" | grep -oE 'txid: [0-9a-f]{64}' | awk '{print $2}')
  V=$(echo "$R"  | grep -oE 'vout: [0-9]+' | awk '{print $2}')
  [ -z "$TX" ] || [ -z "$V" ] && { echo "STOP: $R"; break; }
  curl -s -XPOST localhost:8792/api/admin/engine/mark-spent \
    -H "authorization: Bearer $TOK" -H 'content-type: application/json' \
    -d "{\"outpoint\":\"$TX:$V\"}" >/dev/null
done
```

Each gift claim consumes one free coin; re-stock before a run so `free` covers the expected claims.

## Known limitations / before mainnet

- **Signet only.** `mintClaimGift` / `giftStock` are gated to test networks; lift the guard and set
  real numbers (`perNft`, `cap`) only after a clean signet validation run.
- NFTs minted before the wallet stored `giftInvoice` cannot self-heal (nothing to post); only
  claims from the build that stores it credit the token.
- Amounts are in token units at the token's precision (e.g. 22 units of a 2-decimal token shows as
  `+0.22`).
- The token is co-sealed as an **extra** allocation on the NFT's output. Making the token travel
  with the NFT on resale (true StonkBrokers "container" behaviour) is a separate, larger change
  (the market/listing path would carry both assets on the output when it sells).
