# Federation & P2P Networking — Community Hub 2.4.5

## Architecture Overview
Community Hub combines two complementary layers without duplicating social state:
1. **HTTP Federation (`src/federation/*`, `src/routes/federation.js`)**: Signed `/federation/v1/*` endpoints (`X-Hub-Account`, `X-Hub-Pub`, `X-Hub-Time`, `X-Hub-Nonce`, `X-Hub-Sig`, audience-bound + replay-checked) for delta event sync, anti-entropy head checks, gap filling, snapshots, and fallback DM delivery.
2. **libp2p Resilient Network (`src/net/p2p/*`)**: Single `libp2p` node listening on loopback + exposed via `WsGateway` on the app's existing HTTP port (`Noise XX` encryption + `Yamux` muxing, `GossipSub` topic `cannoi/events`, `Kademlia DHT`, `mDNS`, `Circuit Relay v2` + `DCUtR` + `AutoNAT`).

## Discovery & Bootstrap Flow
1. **Known Peers (`PeerDatabase`)**: Persists previously seen and scored peer candidates in SQLite.
2. **LAN Discovery (`mDNS`)**: Automatic local peer discovery without Internet access.
3. **Encrypted Directory (`DirectoryClient`)**: Contacts configured `P2P_DIRECTORY_SEEDS` (default CANNOI Cloudflare Worker) using AES-256-GCM envelopes keyed by `SHA-256(CLOUDFLARE_SYNC_KEY)` and refreshes registration every 10 minutes.
4. **Fixed / Manifest / DNS Seeds & Peer Crawl (`PeerCrawler`)**: Optional static seeds plus bounded `/p2p/bootstrap` crawling of known public Hubs.
5. **Honest Network State**: Transitions from `NETWORK_INITIALIZING` / `WAITING_FOR_FIRST_PEER` to `NETWORK_JOINED` only when at least one authenticated CANNOI peer is connected.

## Content Sync Scope & Privacy
- **Public events only**: Only `visibility='public'` posts and public profile updates enter the federated ledger or `DistributedIndex`. Followers-only, private, and group posts never leave the origin Hub.
- **Sync scope (`HUB_SYNC_SCOPE`)**: `interest` (default — keeps full ledger history for followed/interacted accounts while routing other public posts to a bounded discovery cache) or `all`.
- **Private Network Isolation (`network_join='off'`)**: Switches the Hub into private mode, clears directory endpoints, withdraws from presence registries, disconnects community peers, and rejects community-linked Hubs when peers request to join the private network.
