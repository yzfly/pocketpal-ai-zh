import type {Voice} from '../../types';

/**
 * 口袋AI：Qwen3-TTS CustomVoice 自带的 9 个音色。`id` 是模型里的说话人名。
 * 每个音色都能读中文、英文等 10 种语言；括号里是它的母语或方言，
 * 读母语最自然。
 */
const qwen = (
  id: string,
  name: string,
  gender: 'f' | 'm',
  language: string,
): Voice => ({id, name, engine: 'qwen', language, gender});

export const QWEN_VOICES: Voice[] = [
  qwen('vivian', 'Vivian · 明亮女声', 'f', 'zh'),
  qwen('serena', 'Serena · 温柔女声', 'f', 'zh'),
  qwen('uncle_fu', 'Uncle Fu · 沉稳男声', 'm', 'zh'),
  qwen('dylan', 'Dylan · 北京话男声', 'm', 'zh'),
  qwen('eric', 'Eric · 四川话男声', 'm', 'zh'),
  qwen('ryan', 'Ryan · 英语男声', 'm', 'en'),
  qwen('aiden', 'Aiden · 美式英语男声', 'm', 'en'),
  qwen('ono_anna', 'Ono Anna · 日语女声', 'f', 'ja'),
  qwen('sohee', 'Sohee · 韩语女声', 'f', 'ko'),
];
