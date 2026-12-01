import { Injectable, Logger } from '@nestjs/common';
import { FlexcubeStatusUpdate } from './dto/flexcube-status-update';
import { IFlexcubeStatusUpdater } from './flexcube.interfaces';

/** TEMPORARY stand-in when no FLEXCUBE database is configured (never in production): logs the status only. */
@Injectable()
export class MockFlexcubeStatusUpdater implements IFlexcubeStatusUpdater {
  private readonly logger = new Logger(MockFlexcubeStatusUpdater.name);

  async updateStatus(update: FlexcubeStatusUpdate): Promise<void> {
    this.logger.log(`MOCK FLEXCUBE update status=${update.finalStatus}`);
  }
}
