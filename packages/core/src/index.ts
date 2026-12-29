import type { Policy, Result, StoryDisposition } from '@glottoflux/contracts';
import { validatePolicy } from '@glottoflux/contracts';
export type PrimarySelection = Readonly<{stepId: string; disposition: Exclude<StoryDisposition,'explicit_skip'>} | {stepId: null; disposition: 'review_only'}>;
/** Pure selection only; I-B must separately prove availability, coverage and actual advancement. */
export function selectPrimary(policy: unknown): Result<PrimarySelection> {
  const validated = validatePolicy(policy);
  if (!validated.ok) return validated;
  const p: Policy = validated.value;
  if (p.advancement.kind === 'review_only') return {ok:true,value:{stepId:null,disposition:'review_only'}};
  const explicit = p.advancement.kind === 'explicit' ? p.advancement : undefined;
  const step = explicit ? p.steps.find(s => s.id === explicit.stepId)
    : p.steps.find(s => s.selector.role === 'target_full') ?? p.steps.find(s => s.selector.role === 'native_full');
  if (!step) return {ok:false,error:{code:'NO_PRIMARY_STEP',path:'advancement'}};
  const disposition = step.selector.role === 'target_full' ? 'full_target' : step.selector.role === 'native_full' ? 'full_native' : 'reduced';
  return {ok:true,value:{stepId:step.id,disposition}};
}
export * from './plan.ts'
export * from './engine.ts'
export * from './hierarchy.ts'
