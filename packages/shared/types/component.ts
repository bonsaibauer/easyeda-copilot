import { z } from "zod";
import { LCSC_uuid } from "./lcsc";

export const ComponentStruct = () => z.object({
    pins: z.array(
        z.object({
            name: z.string(),
            pin_number: z.union([z.number(), z.string()]),
        })
    ),
    price: z.number(),
    name: z.string(),
    manufacturer: z.string(),
    description: z.string(),
    part_uuid: LCSC_uuid(),
    datasheet: z.string().nullable(),
    designatorPattern: z.string().nullable().default(null).describe("example: R?, D?, U?, VT?, J? etc."),
    footprintName: z.string().nullable().default(null)
});

export type Component = z.infer<ReturnType<typeof ComponentStruct>>;

export type ComponentLibrarySource = 'easyeda' | 'lcsc';
export type ComponentLibraryScope = 'system' | 'personal' | 'project' | 'favorite';
export type ComponentLibrarySourceCoverage = 'full' | 'partial';
export type JlcpcbAssemblyFilter = 'any' | 'preferred' | 'required';
export type JlcpcbAssemblyStatus = 'supported' | 'not_supported' | 'unknown';
export type JlcpcbPartClass = 'standard' | 'extended' | 'unknown';

export type LibraryAssetReference = {
    name: string | null;
    uuid: string;
    library_uuid: string;
};

export type ComponentStockAndPrice = {
    stock: number | null;
    unit_price: number | null;
    currency: string | null;
};

export type EasyEdaLibraryComponent = {
    device_uuid: string;
    library_uuid: string;
    source: ComponentLibrarySource;
    source_coverage: ComponentLibrarySourceCoverage;
    name: string;
    description: string | null;
    classification: string[];
    manufacturer: string | null;
    manufacturer_part_number: string | null;
    supplier: string | null;
    lcsc_part_number: string | null;
    symbol: LibraryAssetReference | null;
    footprint: LibraryAssetReference | null;
    model_3d: LibraryAssetReference | null;
    image_uuids: string[];
    sub_part_names: string[];
    jlcpcb_assembly: ComponentStockAndPrice & {
        status: JlcpcbAssemblyStatus;
        part_class: JlcpcbPartClass;
    };
    lcsc: ComponentStockAndPrice & {
        part_number: string | null;
        product_url: string | null;
    };
    datasheet_url: string | null;
    raw_properties: Record<string, string | number | boolean | null>;
    retrieved_at: string;
};

export type EasyEdaLibrarySearchResult = {
    query: string;
    source: ComponentLibrarySource;
    source_coverage: ComponentLibrarySourceCoverage;
    library_scope: ComponentLibraryScope;
    library_uuid: string;
    page: number;
    limit: number;
    scanned_api_pages: number;
    has_more: boolean;
    results: EasyEdaLibraryComponent[];
    notes: string[];
};
