import { Injectable, type OnApplicationBootstrap, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import { type Audience, audiencesOf } from './route-audience.ts';

export interface MarkedRoute {
  /** For example `POST /auth/login`. */
  route: string;
  /** For example `POST /auth/login (AuthController.login)`. */
  name: string;
  audiences: Audience[];
}

/** Stops the start-up if any route does not say who may call it. Runs before the API listens. */
@Injectable()
export class RouteAudienceCheck implements OnApplicationBootstrap {
  constructor(private readonly discovery: DiscoveryService, private readonly scanner: MetadataScanner) {}

  onApplicationBootstrap(): void {
    const wrong = this.routes().filter(({ audiences }) => audiences.length !== 1);
    if (wrong.length === 0) return;
    const problems = wrong.map(({ name, audiences }) => `${name} has ${audiences.length === 0 ? 'none' : audiences.join(' and ')}`);
    throw new Error(`every route needs exactly one of @Public(), @CustomerOnly() and @AdminOnly(): ${problems.join('; ')}`);
  }

  /** Every route of every controller in the running application. */
  routes(): MarkedRoute[] {
    return this.discovery.getControllers().flatMap(({ metatype }) => {
      const controller = metatype as { name: string; prototype: Record<string, object> };
      const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string | string[];
      return this.scanner.getAllMethodNames(controller.prototype)
        .map((method) => ({ method, handler: controller.prototype[method] }))
        .filter(({ handler }) => Reflect.hasMetadata(PATH_METADATA, handler))
        .map(({ method, handler }) => {
          const verb = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
          const path = [prefix, Reflect.getMetadata(PATH_METADATA, handler) as string | string[]].map(String).join('/');
          const route = `${verb} /${path.split('/').filter(Boolean).join('/')}`;
          return { route, name: `${route} (${controller.name}.${method})`, audiences: audiencesOf(handler) };
        });
    });
  }
}
