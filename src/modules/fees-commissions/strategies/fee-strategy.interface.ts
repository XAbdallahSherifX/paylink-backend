export interface IFeeStrategy {
  /** billAmount and the returned fee are 2dp EGP strings. */
  calculate(billAmount: string): string;
}