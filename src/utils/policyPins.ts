/**
 * The inference-policy artifacts this release accepts, each pinned by the
 * SHA-256 of its exact bytes. Constants only: no other code may live here, so a
 * build fingerprint can mask these values and a release review can read every
 * pin in one place (tests/utils/policyPins.test.ts asserts it).
 *
 * The portal serves the clinical-floor and classifier-addenda artifacts by hash.
 */
export const SECOND_READ_POLICY_SHA256 = "1b04eb3153b14bb13bff40e142c76eda0d61d21eccfd86c9ff03dd004e107985";
export const ANSWER_CHECK_POLICY_SHA256 = "ba12ab1f6858b68ed36b7c0551aa3381ffb45b6123eb0aacd09c9316efd27993";
export const CLASSIFIER_INPUT_POLICY_SHA256 = "6b215f9af8cb94c9467852d6bd20f93c3a5c33dd35c649bee77e5f69e0abe4b1";
export const CLINICAL_FLOOR_POLICY_SHA256 = "d4a980236ee3c83eab33162654fe7673f995052c37d937e32bc69bec9aa27ef7";
export const CLASSIFIER_ADDENDA_POLICY_SHA256 = "d25c05f1427bde2971db99479314e7096f8730a7d5d3d53ab3f893f6b77172b9";
// Thin client: the policy this release reads from Synalux instead of carrying it. Safety kinds are served to every signed-in account and
// cached on disk; the routing feature is served to plans with multi-turn and held in memory.
export const LAYER1_RULES_POLICY_SHA256 = "00d018001bc33a442a701ecad4252fcf8d786a6c1dc5a7040e1fa9444856391a";
export const SAFETY_GATE_POLICY_SHA256 = "60537d69e2e1d150776428b483bca5c3729e44f79b72d0822f676d001f592519";
export const BEHAVIOUR_PROTOCOL_POLICY_SHA256 = "e2545e92c78b4388cc04a4a5fcf9acf8dab080ee3ea0dd6cfd04f783970cf59b";
export const ROUTING_SAFETY_POLICY_SHA256 = "d3c4177db72e98b625682dee28e61b04c4c8369eff247bbc2dce701e0070dfc3";
export const MODEL_CATALOGUE_POLICY_SHA256 = "d83e3f93e2e211836be597f8ff9fb0d6525f413c3fec9a59f7a26f90c5473802";
export const ROUTING_FEATURE_POLICY_SHA256 = "f1998b0f5c616225e007bb1f8b85051f5453a1f5605b71a9e3a352e264524970";
// The decision module (decisionModule.ts): the SHA-256 of its signed envelope (registered by the portal).
export const DECISION_MODULE_POLICY_SHA256 = "186bd034d632b4687ee4aaf7ba1a795a1ffbc3caa0ed4711fae369a172895343";
