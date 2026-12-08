/**
 * The inference-policy artifacts this release accepts, each pinned by the
 * SHA-256 of its exact bytes. Constants only: no other code may live here, so a
 * build fingerprint can mask these values and a release review can read every
 * pin in one place (tests/utils/policyPins.test.ts asserts it).
 *
 * The clinical-floor and classifier-addenda pins name an artifact the portal
 * does not serve until its content ships; a client holding one of these pins
 * therefore has no such policy ("absent"), which is the shipped default.
 */
export const SECOND_READ_POLICY_SHA256 = "1b04eb3153b14bb13bff40e142c76eda0d61d21eccfd86c9ff03dd004e107985";
export const ANSWER_CHECK_POLICY_SHA256 = "ba12ab1f6858b68ed36b7c0551aa3381ffb45b6123eb0aacd09c9316efd27993";
export const CLASSIFIER_INPUT_POLICY_SHA256 = "6b215f9af8cb94c9467852d6bd20f93c3a5c33dd35c649bee77e5f69e0abe4b1";
export const CLINICAL_FLOOR_POLICY_SHA256 = "e976fc617acdccc33ebb58c4579f5c4ddebc6a5ed3b5c525afd4c7cfb8786128";
export const CLASSIFIER_ADDENDA_POLICY_SHA256 = "d00558ada41076decfa513d597cc787e6cefb273a1a491df772506e287f956fa";
