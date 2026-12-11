# Publishing & Launch Checklist

Follow these steps to publish `haiwell-cloud-scada-mcp` to npm, register it in the Official Model Context Protocol Registry, and list it across MCP directories.

## 1. Replace Your GitHub Username

Search and replace `YOUR_GITHUB_USERNAME` with your real GitHub handle in:

- `package.json` (`mcpName` and `repository.url`)
- `server.json` (`name` and `repository.url`)
- `README.md` and `README.zh-CN.md` (`git clone` URL)

> **Important:** `package.json` `"mcpName"` and `server.json` `"name"` must match character-for-character (for example: `io.github.alice/haiwell-cloud-scada-mcp`).

## 2. Verify Clean Build & Tarball Contents

```bash
npm run lint
npm run build
npm test
npm pack --dry-run
```

Confirm `npm pack --dry-run` includes only `dist/`, `README.md`, `README.zh-CN.md`, `SKILL.md`, `LICENSE`, `server.json`, and `docs/showcase/` (no `.env`, no `.hwdev` files, no `node_modules`).

## 3. Publish to npm

```bash
npm login
npm publish --access public
```

Verify the standalone `npx` CLI works immediately:

```bash
npx -y haiwell-cloud-scada-mcp --version
```

## 4. Publish to the Official MCP Registry

Install and run the official [`mcp-publisher`](https://github.com/modelcontextprotocol/registry) CLI:

```bash
# Authenticate with GitHub (must own YOUR_GITHUB_USERNAME)
mcp-publisher login github

# Validate and submit server.json
mcp-publisher publish
```

## 5. GitHub Repository Polish & Directory Listings

1. **GitHub Topics**: Add `mcp`, `mcp-server`, `model-context-protocol`, `haiwell`, `scada`, `hmi`, `plc`, `modbus`, `isa-101`, `industrial-automation`.
2. **Directories**: Submit the repo / npm package to:
   - `punkpeye/awesome-mcp-servers` (Industrial / IoT / Hardware category)
   - Smithery (`smithery.ai`)
   - Glama (`glama.ai/mcp/servers`)
3. **Community Reach**:
   - English: `r/PLC`, `r/SCADA`, `r/LocalLLaMA`, Hacker News (`Show HN`) — lead with the rendered HMI SVGs, RS-485 `CDevice::ClearData()` field lesson, and 97.4% token benchmark.
   - Chinese: 掘金、CSDN、知乎工控专栏、V2EX、海为官方论坛 — link directly to `README.zh-CN.md` and the 60-second `npx` setup.
