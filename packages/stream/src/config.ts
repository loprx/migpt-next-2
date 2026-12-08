export type StreamResponseConfig = Partial<{
  /**
   * 句子结束符号，用来切分语句
   *
   * 默认值： 。？！；?!;
   */
  sentenceEndings: string;
  /**
   * 单次响应的最大长度，用来控制句子分片长度
   *
   * 默认值：200
   */
  maxReplyLength: number;
  /**
   * 单个分片的最短长度，不足的分片并入下一段
   *
   * 默认值：8
   *
   * 为什么需要：模型常把「好的。」「嗯。」这种两三字的碎句单独发出来，
   * 一句一播听起来一顿一顿。合并之后再播更自然。
   *
   * 首句不受此限：`firstReplyTimeout` 到点就把已收到的内容播出去，
   * 否则用户要一直等到凑够最短长度才听到第一个字。
   */
  minReplyLength: number;
  /**
   * 首次响应的超时时长（单位：毫秒）
   *
   * 默认值：500 (最小100)
   */
  firstReplyTimeout: number;
}>;

export const kDefaultStreamResponseConfig: StreamResponseConfig = {
  maxReplyLength: 200,
  minReplyLength: 8,
  firstReplyTimeout: 500,
  sentenceEndings: '。？！；?!;',
};
