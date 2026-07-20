import type {
  TopicKey,
  ValidationSpec,
} from "../../memory/hypothesisStore.js";

const SUPPORTED = new Set<TopicKey>([
  "logistics_capacity",
  "pricing_timing",
]);

export function hasValidationEvaluator(topicKey: TopicKey): boolean {
  return SUPPORTED.has(topicKey);
}

export function evaluatorKey(spec: ValidationSpec): TopicKey {
  return spec.category;
}
