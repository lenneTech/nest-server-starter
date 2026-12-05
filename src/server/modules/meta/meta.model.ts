import { CoreModel, Restricted, RoleEnum } from '@lenne.tech/nest-server';
import { Field, ObjectType } from '@nestjs/graphql';

/**
 * Meta model
 */
@ObjectType({ description: 'Metadata of API' })
@Restricted(RoleEnum.ADMIN)
export class Meta extends CoreModel {
  // ===================================================================================================================
  // Properties
  // ===================================================================================================================

  /**
   * Build number (CI pipeline counter) the running API image was built in.
   *
   * Baked into the image at build time (Docker `APP_VERSION_BUILD` ARG; the deploy pipeline, e.g. the
   * lt-monorepo CI, passes the pipeline counter). Always increases and travels with the image through
   * a promotion; `version` then reads `<Major>.<Minor>.<Build>`. Empty for local builds.
   */
  @Field({ description: 'Build number (CI pipeline counter) of the running API build', nullable: true })
  @Restricted(RoleEnum.S_EVERYONE)
  build?: string;

  /**
   * Git commit SHA the running API build was produced from.
   *
   * Baked into the image at build time (Docker `APP_VERSION_COMMIT` ARG, fed
   * from the CI commit SHA — the same value typically used as the image tag).
   * Unlike `version` (a rarely-bumped semver, versioned independently per
   * component) the commit uniquely identifies the exact deployed build, so a
   * frontend and backend deployed together can be compared to detect a
   * mismatched / stale container after a partial rollout. Falls back to
   * `'unknown'` for local / un-tagged builds.
   */
  @Field({ description: 'Git commit SHA of the running API build' })
  @Restricted(RoleEnum.S_EVERYONE)
  commit: string;

  /**
   * Environment of API
   */
  @Field({ description: 'Environment of API' })
  @Restricted(RoleEnum.S_EVERYONE)
  environment: string;

  /**
   * Name of API
   */
  @Field({ description: 'Title of API' })
  @Restricted(RoleEnum.S_EVERYONE)
  title: string;

  /**
   * Package title of API
   */
  @Field({ description: 'Package name of API' })
  @Restricted(RoleEnum.S_EVERYONE)
  package: string;

  /**
   * Version of API for people: `<Major>.<Minor>.<Build>` when the image carries a build number,
   * otherwise the version from meta.json
   */
  @Field({ description: 'Version of API' })
  @Restricted(RoleEnum.S_EVERYONE)
  version: string;

  // ===================================================================================================================
  // Methods
  // ===================================================================================================================

  /**
   * Initialize instance with default values instead of undefined
   */
  override init() {
    super.init();
    // Nothing more to initialize yet
    return this;
  }

  /**
   * Map input
   */
  override map(input) {
    super.map(input);
    // There is nothing to map yet. Non-primitive variables should always be mapped.
    // If something comes up, you can use `mapClasses` / `mapClassesAsync` from ModelHelper.
    return this;
  }

  /**
   * Verification of the user's rights to access the properties of this object
   *
   * Meta is public on purpose: `GET /meta` and the `getMeta` query answer every caller, signed in
   * or not (`@Roles(S_EVERYONE)`), and every field is `@Restricted(S_EVERYONE)`. Title, package,
   * version, environment and commit identify the running build, so a frontend can tell whether
   * it talks to the API it was deployed with. A field added here that is not meant for everybody
   * is removed in this method for callers without the role, and gets its own `@Restricted`.
   */
  override securityCheck(_user: unknown, _force?: boolean) {
    return this;
  }
}
