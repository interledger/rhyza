import { ILogger } from 'common-types-lib';
import { IPalPeerRepository } from './interfaces';
import {
  CannotCreateDuplicatePeerError,
  DuplicateRoutePrefixError,
  PeerAlreadyActiveError,
  PeerAlreadyInactiveError,
  PeerNotFoundError
} from './errors';
import { IPalPeerCommunicationMethodDefinition, PalPeer } from './entity';
import {
  choosePeerForDestination,
  normalizeRoutePrefixes,
  routeCandidateAddresses,
  routeCollision
} from './routing';
import {
  PeerActivatedEvent,
  PeerCreatedEvent,
  PeerCreationCompletedEvent,
  PeerDeactivatedEvent,
  PeerDomainEvent
} from 'pal-public-types-lib';

export class PeerAggregate {
  private readonly _logger: ILogger;
  private readonly _repo: IPalPeerRepository;
  private readonly _uncommittedDomainEvents: PeerDomainEvent[];

  constructor(repo: IPalPeerRepository, logger: ILogger) {
    this._logger = logger.child(this.constructor.name);
    this._repo = repo;
    this._uncommittedDomainEvents = [];
  }

  private async _fetchOrThrow(peerId: string): Promise<PalPeer> {
    const found = await this._repo.fetch([peerId]);

    if (found.length == 0) {
      this._logger.warn(
        `Peer with id: ${peerId} not found in associateLedgerAccountsAndActivate()`
      );
      throw new PeerNotFoundError('Peer with id: ' + peerId + ' not found');
    }

    return PalPeer.fromDto(found[0]);
  }

  /**
   * `commMethod` with its route prefixes checked and normalized.
   *
   * @throws InvalidRoutePrefixError when a prefix isn't an ILP address
   *   prefix.
   * @throws DuplicateRoutePrefixError when another peer already routes by
   *   one of its addresses, so that the longest match stays unique.
   */
  private async _checkedCommMethod(
    peerId: string,
    commMethod: IPalPeerCommunicationMethodDefinition
  ): Promise<IPalPeerCommunicationMethodDefinition> {
    const routePrefixes = normalizeRoutePrefixes(
      commMethod.routePrefixes ?? []
    );
    const checked = { ...commMethod, routePrefixes };
    const others = await this._repo.fetchByIlpRouteAddresses([
      commMethod.staticAddress,
      ...routePrefixes
    ]);
    for (const other of others) {
      if (other.id === peerId) {
        continue;
      }
      const collision = routeCollision(
        { staticAddress: commMethod.staticAddress, routePrefixes },
        other
      );
      if (collision !== null) {
        throw new DuplicateRoutePrefixError(
          `Route prefix ${collision} already exists on peer ${other.id}`
        );
      }
    }
    return checked;
  }

  get uncommittedDomainEvents(): PeerDomainEvent[] {
    return this._uncommittedDomainEvents;
  }

  clearUncommittedDomainEvents(): void {
    this._uncommittedDomainEvents.length = 0;
  }

  async createPeer(
    peerId: string,
    name: string,
    assetCode: string,
    assetScale: number,
    commMethod: IPalPeerCommunicationMethodDefinition
  ): Promise<void> {
    const existing = await this._repo.fetch([peerId]);

    if (existing.length > 0) {
      throw new CannotCreateDuplicatePeerError(
        'Peer with id: ' + peerId + ' already exists'
      );
    }

    const checked = await this._checkedCommMethod(peerId, commMethod);
    const peer = new PalPeer(peerId, name, assetCode, assetScale);
    peer.setCommunicationMethodDefinition(checked);

    await this._repo.store(peer.toDto());
    this._uncommittedDomainEvents.push(
      new PeerCreatedEvent({ peerId: peerId, assetCode: assetCode })
    );
    this._logger.debug(`Peer ${peerId} and assetCode: ${assetCode} created`);
  }

  async getPeer(peerId: string): Promise<PalPeer | null> {
    const found = await this._repo.fetch([peerId]);

    if (found.length == 0) {
      return null;
    }

    return PalPeer.fromDto(found[0]);
  }

  /**
   * The peer a packet to `destination` goes to: the one with the longest
   * whole-segment match, by a route prefix or by its own address one
   * segment above the destination (RZB-5). Null if none matches.
   */
  async getPeerForIlpDestination(destination: string): Promise<PalPeer | null> {
    const candidates = await this._repo.fetchByIlpRouteAddresses(
      routeCandidateAddresses(destination)
    );
    const chosen = choosePeerForDestination(destination, candidates);
    return chosen ? PalPeer.fromDto(chosen) : null;
  }

  async getPeerByIlpAddress(staticAddress: string): Promise<PalPeer | null> {
    const found = await this._repo.fetchByCommsMethodAndAddress(
      'ILP',
      staticAddress
    );

    if (!found) {
      return null;
    }

    return PalPeer.fromDto(found);
  }

  async setCommunicationMethodDefinition(
    peerId: string,
    commMethod: IPalPeerCommunicationMethodDefinition
  ) {
    const peer = await this._fetchOrThrow(peerId);
    const checked = await this._checkedCommMethod(peerId, commMethod);

    peer.setCommunicationMethodDefinition(checked);

    this._logger.info(
      `Peer ${peerId} communication method updated to ${commMethod}`
    );
    await this._repo.store(peer.toDto());
  }

  async associateLedgerAccountsAndActivate(
    peerId: string,
    peerLiquidityAccId: string,
    peerClearingAccId: string,
    aseLiquidityAccId: string,
    aseClearingAccId: string,
    suspenseAccId: string
  ): Promise<void> {
    const peer = await this._fetchOrThrow(peerId);

    peer.associateLedgerAccounts(
      peerLiquidityAccId,
      peerClearingAccId,
      aseLiquidityAccId,
      aseClearingAccId,
      suspenseAccId
    );
    peer.activate();

    await this._repo.store(peer.toDto());

    this._uncommittedDomainEvents.push(
      new PeerCreationCompletedEvent({ peerId: peerId })
    );

    this._logger.debug(
      `Peer ${peerId} and assetCode: ${peer.assetCode} now has ledger accounts associated and has been activated`
    );
  }

  async activate(peerId: string): Promise<void> {
    const peer = await this._fetchOrThrow(peerId);

    if (peer.active) {
      throw new PeerAlreadyActiveError(`Peer ${peerId} is already active`);
    } else {
      peer.activate();
      this._uncommittedDomainEvents.push(
        new PeerActivatedEvent({ peerId: peerId })
      );
    }

    this._logger.info(`Peer ${peerId} activated`);
    await this._repo.store(peer.toDto());
  }

  async deactivate(peerId: string): Promise<void> {
    const peer = await this._fetchOrThrow(peerId);

    if (!peer.active) {
      throw new PeerAlreadyInactiveError(`Peer ${peerId} is not active`);
    } else {
      peer.deactivate();
      this._uncommittedDomainEvents.push(
        new PeerDeactivatedEvent({ peerId: peerId })
      );
    }

    this._logger.info(`Peer ${peerId} deactivated`);
    await this._repo.store(peer.toDto());
  }
}
