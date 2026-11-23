import {
  AlreadyExists,
  FailedPrecondition,
  InvalidArgument,
  NotFound,
  PermissionDenied,
  Unavailable
} from 'common-types-lib';

export class InvalidInteractionError extends FailedPrecondition {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class UnknownInteractionError extends NotFound {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class UnknownAccessTokenError extends NotFound {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InvalidGrantError extends FailedPrecondition {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InsufficientGrantError extends FailedPrecondition {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InvalidGrantInputError extends InvalidArgument {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class DuplicateGrantError extends AlreadyExists {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class GrantNotFoundError extends NotFound {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class UnauthorizedRequestError extends PermissionDenied {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class ContinuationTooFastError extends FailedPrecondition {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InvalidContinuationError extends FailedPrecondition {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InvalidTokenRotationError extends FailedPrecondition {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

// The issuer ASE did not approve or decline a card authorization grant
// before its decision deadline.
export class CardAuthorizationTimeoutError extends Unavailable {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

// An approve or decline callback for a grant that isn't a card authorization.
export class NotCardAuthorizationGrantError extends InvalidArgument {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

// An approve or decline callback after the decision deadline, or for a card
// authorization that is already decided or no longer pending.
export class CardAuthorizationFinalizedError extends FailedPrecondition {
  constructor(message?: string) {
    super(message);
    this.name = this.constructor.name;
  }
}
