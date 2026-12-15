export interface IIlpClientHttpOutgoing {
  endpoint: string;
  callbackEndpoint: string;
  authToken: string;
}

export interface IIlpClientHttpIncoming {
  authToken?: string;
}

export interface IIlpClientHttp {
  outgoing: IIlpClientHttpOutgoing;
  incoming?: IIlpClientHttpIncoming;
}

export interface IIlpClientPeer {
  id: string;
  http: IIlpClientHttp;
  isActive?: boolean;
}

// An outbound packet whose Fulfill was processed after its Prepare expired
export interface IIlpClientLateFulfill {
  // The Request-Id the peer got with the Prepare
  requestId: string;
  // The Prepare's amount, as sent
  amount: string;
  fulfilledAt: Date;
}

export class IlpClientUnknownError extends Error {}
export class IlpClientPeerAlreadyExistsError extends Error {}
export class IlpClientPeerNotFoundError extends Error {}
