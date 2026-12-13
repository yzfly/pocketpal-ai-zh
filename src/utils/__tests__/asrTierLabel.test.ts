import {l10n} from '../../locales';
import {ASR_TIER_ORDER} from '../../services/asr/constants';
import {asrTierHint, asrTierLabel} from '../asrTierLabel';

describe('asrTierLabel', () => {
  it('names every tier', () => {
    expect(ASR_TIER_ORDER.map(tier => asrTierLabel(tier, l10n.en))).toEqual([
      'Base',
      'Small',
      'Large Turbo',
      'Qwen3-ASR 0.6B',
      'Qwen3-ASR 1.7B',
    ]);
  });

  it('gives every tier its hint', () => {
    expect(ASR_TIER_ORDER.map(tier => asrTierHint(tier, l10n.en))).toEqual([
      'Default, fast',
      'More accurate, slower. Better for other languages',
      'Very slow on most phones',
      'Q8 · RAM ≈ 1.8 GB',
      'Q8 · RAM ≈ 3.6 GB',
    ]);
  });
});
