import { baseConfig } from '@mi-gpt/config/tsup';
import { defineConfig } from 'tsup';

export default defineConfig({
  ...baseConfig,
  // 把 intent.yaml 当成字符串内联进产物：它是代码自带的默认意图规则，
  // 必须随镜像一起走，不能指望运行时再去磁盘上找这个文件。
  loader: { '.yaml': 'text' },
});
