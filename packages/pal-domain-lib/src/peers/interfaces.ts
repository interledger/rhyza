import { IPalPeerDto } from 'pal-public-types-lib';

export interface IPalPeerRepository {
  store(asset: IPalPeerDto): Promise<void>;
  fetch(ids: string[]): Promise<IPalPeerDto[]>;
  fetchByCommsMethodAndAddress(
    commType: 'ILP',
    staticAddress: string
  ): Promise<IPalPeerDto | null>;
  // Peers with ILP communication whose own address or one of whose route
  // prefixes is one of `addresses`, matched exactly.
  fetchByIlpRouteAddresses(addresses: string[]): Promise<IPalPeerDto[]>;
}
