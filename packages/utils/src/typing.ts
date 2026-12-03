/**
 * 递归可选化的工具类型。
 *
 * 函数要先单独判一次：函数也 `extends object`，若一并丢给 `DeepPartial`，
 * 它会被映射成一个没有任何键的空对象类型，调用签名就丢了——上层拿到
 * `config.someCallback` 时会得到一个「不能调用」的类型。配置里放函数
 * （比如惰性注入的设备会话取法 `miDevice`）正是这种情况。
 */
export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends (...args: any[]) => any
    ? T[P]
    : T[P] extends object
      ? DeepPartial<T[P]>
      : T[P];
};

export type MakeOptional<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export type MakeRequired<T, K extends keyof T> = T & Required<Pick<T, K>>;

export type Prettify<T> = {
  [K in keyof T]: T[K];
} & {};
