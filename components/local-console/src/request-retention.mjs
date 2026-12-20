import path from 'node:path';
import {atomicWrite, readJson} from './catalog.mjs';

const filename = 'request-retention.json';

function validateDays(days) {
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new RangeError('请求明细保留天数须为 1 至 3650 的整数');
  }
  return days;
}

export function readRetentionDays(directory) {
  try {
    return validateDays(readJson(path.join(directory, filename)).value?.days);
  } catch (error) {
    if (error.code === 'ENOENT') return 30;
    throw error;
  }
}

export function writeRetentionDays(directory, days) {
  const settings = {days: validateDays(days)};
  atomicWrite(path.join(directory, filename), settings);
  return settings;
}

export function retentionCutoff(days, now = Date.now()) {
  const date = new Date(now);
  date.setDate(date.getDate() - validateDays(days) + 1);
  return date.setHours(0, 0, 0, 0);
}
