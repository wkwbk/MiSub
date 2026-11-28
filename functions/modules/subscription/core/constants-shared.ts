import {
  DEFAULT_RELAY_GROUP,
  DEFAULT_SELECT_GROUP,
  FINAL_FALLBACK_GROUP,
  RELAY_CHAIN_GROUP,
  RELAY_ENTRY_GROUP,
} from '../templates/builtin-rules-provider.js';

export const DEFAULT_TEST_URL = 'http://www.gstatic.com/generate_204';
export const QURE_ICON_REPO = 'https://raw.githubusercontent.com/Koolson/Qure/master/IconSet/Color';

export const POLICY_GROUP_ICONS: Readonly<Record<string, string>> = Object.freeze({
  [DEFAULT_SELECT_GROUP]: `${QURE_ICON_REPO}/Proxy.png`,
  [DEFAULT_RELAY_GROUP]: `${QURE_ICON_REPO}/Proxy.png`,
  [FINAL_FALLBACK_GROUP]: `${QURE_ICON_REPO}/Final.png`,
  [RELAY_CHAIN_GROUP]: `${QURE_ICON_REPO}/Proxy.png`,
  [RELAY_ENTRY_GROUP]: `${QURE_ICON_REPO}/Airport.png`,
  '♻️ 自动选择': `${QURE_ICON_REPO}/Speedtest.png`,
  '🔯 故障转移': `${QURE_ICON_REPO}/Relay.png`,
  '🎬 视频广告': `${QURE_ICON_REPO}/Reject.png`,
  '🎥 流媒体': `${QURE_ICON_REPO}/Video.png`,
  '🍎 Apple': `${QURE_ICON_REPO}/Apple.png`,
  'Ⓜ️ Microsoft': `${QURE_ICON_REPO}/Microsoft.png`,
  '📲 Telegram': `${QURE_ICON_REPO}/Telegram.png`,
  '🎧 Spotify': `${QURE_ICON_REPO}/Spotify.png`,
  '🇭🇰 香港节点': `${QURE_ICON_REPO}/Hong_Kong.png`,
  '🇹🇼 台湾节点': `${QURE_ICON_REPO}/Taiwan.png`,
  '🇯🇵 日本节点': `${QURE_ICON_REPO}/Japan.png`,
  '🇸🇬 狮城节点': `${QURE_ICON_REPO}/Singapore.png`,
  '🇺🇸 美国节点': `${QURE_ICON_REPO}/United_States.png`,
  '🇰🇷 韩国节点': `${QURE_ICON_REPO}/South_Korea.png`,
  '🇬🇧 英国节点': `${QURE_ICON_REPO}/United_Kingdom.png`,
});
