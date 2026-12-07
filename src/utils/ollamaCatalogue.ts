/** The installer's Ollama model data: the tags the product ships and what each is for. This is data, the one place an
 * Ollama model name lives in Prism's code (like the oMLX download list). A tag here only says what "install a model" can
 * fetch and which size class a shipped tag is of when Ollama does not report a size; the roles are settings. */
import type { OllamaSizeClass } from "./ollamaSizeClasses.js";

/** Where the shipped tags are pulled from, and the bare family their local aliases use. */
export const OLLAMA_REGISTRY_NAMESPACE = "dcostenco/prism-coder";
export const OLLAMA_LOCAL_FAMILY = "prism-coder";
export type OllamaCatalogueRole = "tier" | "classifier" | "second_read" | "default";
export interface OllamaCatalogueEntry {
    tag: string;
    sizeClass: OllamaSizeClass;
    /** `tier`: tried in the walk of the shipped tiers. `classifier`: qualified as the Layer 1 safety classifier.
     *  `second_read`: the larger model the Layer 1 second read uses. `default`: what a background task uses when nothing is chosen. */
    roles: readonly OllamaCatalogueRole[];
}
/** Largest first, the order the tiers are tried in. */
export const OLLAMA_CATALOGUE: ReadonlyArray<OllamaCatalogueEntry> = Object.freeze([
    { tag: "prism-coder:27b", sizeClass: "27b", roles: ["tier"] },
    { tag: "prism-coder:9b", sizeClass: "9b", roles: ["tier", "second_read", "default"] },
    { tag: "prism-coder:4b", sizeClass: "4b", roles: ["tier", "classifier"] },
    { tag: "prism-coder:2b", sizeClass: "2b", roles: ["tier"] },
]);
export const ollamaCatalogueTags = (role: OllamaCatalogueRole): string[] => OLLAMA_CATALOGUE.filter(entry => entry.roles.includes(role)).map(entry => entry.tag);
/** The one tag for a role that has exactly one; undefined when the data has none. */
export const ollamaCatalogueTag = (role: OllamaCatalogueRole): string | undefined => ollamaCatalogueTags(role)[0];
export const ollamaCatalogueEntry = (tag: string): OllamaCatalogueEntry | undefined => OLLAMA_CATALOGUE.find(entry => entry.tag === tag);
