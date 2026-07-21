# easyeda-copilot-mcp

MCP server for EasyEDA Copilot.

It connects MCP clients such as Codex or Claude Code to EasyEDA Desktop through the EasyEDA Copilot extension. It supports schematic work, component search, PCB placement, assembly, routing, inspection, and DRC.

## Requirements

- EasyEDA Desktop V3.2.149.
- EasyEDA Copilot extension with `External Interactions` enabled.
- An MCP-capable client such as Codex or Claude Code.

## Usage

1. Add this MCP server to your MCP client.
2. Start the MCP client with this server enabled.
3. Open EasyEDA Desktop.
4. Open the target schematic or PCB document.
5. EasyEDA Copilot connects automatically. Use `Copilot -> MCP` only to pause or resume scanning.

## Component Library Workflow

The MCP integration can search the component library available through the connected EasyEDA Desktop instance, return EasyEDA and LCSC identities, show JLCPCB assembly status and part class, expose available stock and price data, download datasheets for analysis, and attach an explicitly selected component to the schematic cursor.

Use `search_easyeda_library` first, inspect a candidate with `get_easyeda_component_details`, optionally retrieve its PDF with `download_component_datasheet`, then call `place_easyeda_component` only after selection. Exact LCSC numbers receive full lookup coverage. Free-text LCSC searches are marked as partial because EasyEDA's public extension API does not expose the separate LCSC user-interface search engine.

Assembly, stock, and price values are snapshots and may be absent. The tools distinguish supported, unsupported, and unknown JLCPCB status. They do not place orders, create PCBA quotations, or confirm the user's final schematic click.

## PCB Workflow

PCB features are available through MCP clients, not through the built-in Copilot chat.

The MCP integration can:

- generate board outline and component placement from a schematic;
- create mechanical and final placement previews before import;
- assemble approved placement into the opened EasyEDA PCB document;
- run the bundled auto-router and import the generated tracks;
- rebuild GND pours and stitching vias after auto-routing;
- clear existing routing when it must be regenerated;
- preview and inspect PCB objects, nets, and components;
- run EasyEDA PCB DRC and manage the copper-layer count.

Typical workflow: review mechanical preview, approve final placement, import it into the target PCB document, then route and run DRC. Existing tracks are preserved by default; clear routing before requesting a full reroute.

## Build

```bash
git clone https://github.com/biosshot/easyeda-copilot
cd easyeda-copilot/mcp
npm install
npm run build
```

## MCP Config With npx

Codex:

```bash
codex mcp add easyeda-copilot -- npx easyeda-copilot-mcp
```

Claude Code:

```bash
claude mcp add easyeda-copilot -- npx easyeda-copilot-mcp
```

Generic MCP config:

```json
{
  "mcpServers": {
    "easyeda-copilot": {
      "command": "npx",
      "args": ["-y", "easyeda-copilot-mcp"]
    }
  }
}
```

## MCP Config With node

```json
{
  "mcpServers": {
    "easyeda-copilot": {
      "command": "node",
      "args": ["/absolute/path/to/easyeda-copilot/mcp/dist/index.js"]
    }
  }
}
```
