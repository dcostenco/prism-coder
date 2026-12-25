/** The installer's Ollama model data: the tags the product ships and what each is for. Synalux serves it (the pinned
 * "model-catalogue" artifact); no model name is in Prism's code. A tag only says what "install a model" can fetch and which
 * size class a shipped tag is of when Ollama does not report a size; the roles are settings. Without a verified catalogue the
 * lists are empty: nothing is offered for install, and prism_infer hands its requests to the host. */
import type { OllamaSizeClass } from "./ollamaSizeClasses.js";
import { activePolicySnapshot } from "./thinPolicy.js";

/** One oMLX download the installer offers (the served model-catalogue's omlx.models). */
export interface OmlxSetupModel { id: string; repo: string; revision: string; label: string; approximateGB: number; role: "classifier" | "coder" }
interface ModelCatalogue {
    ollama: { registry_namespace: string; local_family: string; models: ReadonlyArray<OllamaCatalogueEntry> };
    omlx: { models: ReadonlyArray<OmlxSetupModel> };
    ceiling_size_classes: readonly string[];
    /** The managed embedding identity: what a Synalux embedding response must say it is (model, vector size, task type). */
    embedding: { model: string; dimensions: number; task_type: string };
}
/** The operation's verified model catalogue, or null. */
export const modelCatalogue = (): ModelCatalogue | null => activePolicySnapshot().model_catalogue as unknown as ModelCatalogue | null;

/** Where the shipped tags are pulled from, and the bare family their local aliases use ("" without a catalogue). */
export const OLLAMA_REGISTRY_NAMESPACE = (): string => modelCatalogue()?.ollama.registry_namespace ?? "";
export const OLLAMA_LOCAL_FAMILY = (): string => modelCatalogue()?.ollama.local_family ?? "";
/** The name a shipped tag is pulled by; any other tag is its own. */
export function ollamaRegistrySource(tag: string): string {
    const family = OLLAMA_LOCAL_FAMILY(), namespace = OLLAMA_REGISTRY_NAMESPACE();
    return family && namespace && tag.startsWith(`${family}:`) ? namespace + tag.slice(family.length) : tag;
}
export const ollamaPullCommand = (tag: string): string => `ollama pull ${ollamaRegistrySource(tag)}`;
export type OllamaCatalogueRole = "tier" | "classifier" | "second_read" | "default";
export interface OllamaCatalogueEntry {
    tag: string;
    sizeClass: OllamaSizeClass;
    /** `tier`: tried in the walk of the shipped tiers. `classifier`: qualified as the Layer 1 safety classifier.
     *  `second_read`: the larger model the Layer 1 second read uses. `default`: what a background task uses when nothing is chosen. */
    roles: readonly OllamaCatalogueRole[];
}
/** Largest first, the order the tiers are tried in. */
export const OLLAMA_CATALOGUE = (): ReadonlyArray<OllamaCatalogueEntry> => modelCatalogue()?.ollama.models ?? [];
export const ollamaCatalogueTags = (role: OllamaCatalogueRole): string[] => OLLAMA_CATALOGUE().filter(entry => entry.roles.includes(role)).map(entry => entry.tag);
/** The one tag for a role that has exactly one; undefined when the data has none. */
export const ollamaCatalogueTag = (role: OllamaCatalogueRole): string | undefined => ollamaCatalogueTags(role)[0];
export const ollamaCatalogueEntry = (tag: string): OllamaCatalogueEntry | undefined => OLLAMA_CATALOGUE().find(entry => entry.tag === tag);
