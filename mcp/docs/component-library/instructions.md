# Component Library Workflow

Use these tools to search the library exposed by the connected EasyEDA Desktop instance, inspect candidates, retrieve datasheets, and place an explicitly selected part on the schematic cursor.

## Tools

- `search_easyeda_library`: searches by text or exact LCSC part number and returns normalized identity, symbol, footprint, model, JLCPCB assembly, inventory, price, datasheet, and raw API properties.
- `get_easyeda_component_details`: refreshes one selected device by EasyEDA device UUID and library UUID.
- `download_component_datasheet`: downloads a selected component's PDF to a temporary local path for analysis.
- `place_easyeda_component`: attaches the selected component to the EasyEDA schematic cursor. The user still chooses the final position and clicks in EasyEDA.

## Recommended Selection Flow

1. Call `search_easyeda_library` with the user's electrical and package requirements.
2. Compare candidates using exact manufacturer part number, package, footprint, lifecycle data, JLCPCB status, stock, price, and datasheet presence.
3. Call `get_easyeda_component_details` for the shortlisted device UUIDs. Treat the returned `raw_properties` as supplementary data because EasyEDA may change or omit catalog fields.
4. Download and analyze the datasheet when electrical limits, pin functions, package dimensions, thermal performance, or application constraints decide suitability.
5. Present the best candidates and their tradeoffs to the user. Do not place a component until the user has selected it or the request already identifies one unambiguously.
6. Call `place_easyeda_component` with the selected device UUID and library UUID. For multipart devices, also pass the requested subpart.

## Source Semantics

`source: "easyeda"` uses EasyEDA's public extension search API.

`source: "lcsc"` has two modes:

- An exact LCSC number such as `C25804` uses EasyEDA's `getByLcscIds` API and reports `source_coverage: "full"`.
- Free-text search uses EasyEDA's search API and keeps only results with an LCSC identity. It reports `source_coverage: "partial"` because the separate LCSC Electronics search engine shown in the EasyEDA user interface is not exposed by the public extension API.

The default `library_scope` is `system`. Personal, project, and favorite scopes require a matching library in the connected EasyEDA account or project. A supplied `library_uuid` takes precedence over scope discovery.

## JLCPCB Assembly and Commercial Data

Use `jlcpcb_assembly_status` as a three-state value:

- `supported`: the available EasyEDA data positively identifies JLCPCB assembly support.
- `not_supported`: the available data explicitly rejects assembly support.
- `unknown`: EasyEDA did not return enough information. Never present this as unsupported.

`jlcpcb_part_class` is `standard`, `extended`, or `unknown`. Inventory and price are snapshots returned by EasyEDA and can be missing or stale. Always expose `retrieved_at`, currency, and unknown values; do not promise current stock, final price, lead time, or successful procurement. This workflow does not submit a JLCPCB order or create a PCBA quotation.

Use `jlcpcb_assembly: "required"` only when unsupported and unknown results must be excluded. Use `"preferred"` to rank supported parts first without hiding alternatives. `in_stock: true` excludes results that do not contain positive stock data, including unknown stock.

## Datasheet Retrieval and Analysis

`download_component_datasheet` accepts the normalized component returned by search/details. It first uses a direct PDF URL. If only an LCSC product URL or LCSC number is available, it may discover the linked PDF from that page. The downloader rejects local/private network targets, limits redirects and file size, and verifies the PDF signature.

The output is a local temporary path, not permanent storage. Analyze the PDF with the client's available local document tools. Verify at least:

- absolute maximum and recommended operating conditions;
- supply, current, voltage, frequency, and temperature requirements;
- pinout and alternate functions against the EasyEDA symbol;
- package name and dimensions against the footprint;
- required external components and reference design constraints;
- lifecycle or qualification requirements relevant to the design.

Call out conflicts between catalog metadata, symbol/footprint data, and the datasheet. The manufacturer datasheet should control electrical interpretation, but a mismatch must be resolved before placement.

## Placement Boundary

`place_easyeda_component` works only with an open schematic document. It validates that the library device exists, checks multipart names, and attaches the component to the cursor. The API returns before the user clicks, so success means "ready on cursor," not "placed in document." It does not select a part automatically, place PCB footprints, create a BOM, or start JLCPCB assembly/order operations.
