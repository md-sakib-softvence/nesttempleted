import {
  Injectable,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { CreateFanDto } from '../dto/create-fan.dto';
import { UpdateFanDto } from '../dto/update-fan.dto';
import { PrismaService } from '../../../prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import {
  buildPrismaQuery,
  calculatePaginationMeta,
  QueryOptions,
} from '../../utils/query.util';
import { getPreSignedUrl, deleteImageFromS3 } from '../../utils/s3.util';
import { generateFanId } from '../utils/generate-id.util';
import { createActivities } from '../../utils/activity.util';
import { JwtService } from '@nestjs/jwt';
import { MailService } from '../../mail/mail.service';
import {
  assertFanOrPlayerEmailAvailable,
  normalizeAccountEmail,
} from '../../utils/account-email.util';

@Injectable()
export class FanService {
  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private mailService: MailService,
  ) {}

  async createFan(
    createFanDto: CreateFanDto,
    options: { awardSignupBonus?: boolean } = {},
  ) {
    const normalizedEmail = normalizeAccountEmail(createFanDto.email);
    const existingFan = await this.prisma.fan.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
    });

    if (existingFan) {
      if (existingFan.isDeleted) {
        const token = await this.jwtService.signAsync(
          { sub: existingFan.fanId, email: existingFan.email },
          {
            secret: process.env.JWT_SECRET,
            expiresIn: (process.env.RECOVERY_TOKEN_EXPIRATION || '15m') as any,
          },
        );
        await this.mailService.sendRecoveryLink(
          existingFan.email,
          token,
          existingFan.firstName,
        );
        throw new ConflictException(
          'This account has been deactivated. A recovery link has been sent to your email.',
        );
      }
      throw new ConflictException('Fan with this email already exists');
    }

    await assertFanOrPlayerEmailAvailable(this.prisma, normalizedEmail, 'FAN');

    const { password, coins, ...rest } = createFanDto;
    const hashedPassword = await bcrypt.hash(
      password,
      Number(process.env.BCRYPT_SALT_ROUNDS) || 10,
    );
    const showFanId = await generateFanId(this.prisma);

    const signupBonus = options.awardSignupBonus ? 100 : 0;
    const newFan = await this.prisma.$transaction(async (tx) => {
      const createdFan = await tx.fan.create({
        data: {
          ...rest,
          email: normalizedEmail,
          password: hashedPassword,
          showFanId,
          coins: options.awardSignupBonus ? signupBonus : (coins ?? 0),
        },
      });

      if (options.awardSignupBonus) {
        await tx.fanCoinTransaction.create({
          data: {
            fanId: createdFan.fanId,
            type: 'SEED_CREDIT',
            amount: signupBonus,
            balanceAfter: signupBonus,
            description: 'New fan registration bonus',
          },
        });
      }

      return createdFan;
    });

    const title = 'Fan Creation';
    const description =
      `Fan ${newFan.firstName} ${newFan.surname || ''} (${newFan.email}) was successfully created.`.replace(
        '  ',
        ' ',
      );
    await createActivities(this.prisma, title, description, 'FAN');

    try {
      await this.mailService.sendWelcomeEmail(
        newFan.email,
        newFan.firstName,
        password,
      );
    } catch (error) {
      console.error('Failed to send welcome email to fan:', error);
    }

    return newFan;
  }

  async updateFan(id: string, updateFanDto: UpdateFanDto) {
    const existingFan = await this.prisma.fan.findUnique({
      where: { fanId: id },
    });

    if (!existingFan) {
      throw new NotFoundException('Fan not found');
    }

    const normalizedEmail = updateFanDto.email
      ? normalizeAccountEmail(updateFanDto.email)
      : undefined;
    if (
      normalizedEmail &&
      normalizedEmail !== normalizeAccountEmail(existingFan.email)
    ) {
      await assertFanOrPlayerEmailAvailable(this.prisma, normalizedEmail, 'FAN', {
        role: 'FAN',
        id: existingFan.fanId,
      });
    }

    if (
      updateFanDto.username &&
      updateFanDto.username !== existingFan.username
    ) {
      const usernameTaken = await this.prisma.fan.findFirst({
        where: { username: updateFanDto.username },
      });
      if (usernameTaken) {
        throw new ConflictException('This username is already used');
      }
    }

    if (
      updateFanDto.gamerTag &&
      updateFanDto.gamerTag !== existingFan.gamerTag
    ) {
      const gamerTagTaken = await this.prisma.fan.findFirst({
        where: { gamerTag: updateFanDto.gamerTag },
      });
      if (gamerTagTaken) {
        throw new ConflictException('This Gamer Tag is already used');
      }
    }

    const { password, profileImage, ...restData } = updateFanDto;
    let hashedPassword: string | undefined = undefined;
    if (password) {
      hashedPassword = await bcrypt.hash(
        password,
        Number(process.env.BCRYPT_SALT_ROUNDS) || 10,
      );
    }

    if (profileImage && existingFan.profileImage) {
      await deleteImageFromS3(existingFan.profileImage);
    }

    return this.prisma.fan.update({
      where: { fanId: id },
      data: {
        ...restData,
        ...(normalizedEmail ? { email: normalizedEmail } : {}),
        ...(profileImage ? { profileImage } : {}),
        ...(hashedPassword ? { password: hashedPassword } : {}),
      },
    });
  }

  async getFanById(id: string) {
    if (!id) {
      throw new NotFoundException('Fan ID is required');
    }

    const fan = await this.prisma.fan.findUnique({
      where: { fanId: id },
    });

    if (!fan || fan.isDeleted) {
      throw new NotFoundException('Fan not found');
    }

    if (fan.profileImage) {
      fan.profileImage = await getPreSignedUrl(fan.profileImage);
    }

    const playerProfile = await this.prisma.player.findFirst({
      where: {
        email: { equals: fan.email, mode: 'insensitive' },
        isDeleted: false,
      },
      select: { playerId: true },
    });

    const following = await this.prisma.follower.count({
      where: { fanId: fan.fanId },
    });

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password, ...fanWithoutPassword } = fan;
    return {
      ...fanWithoutPassword,
      following,
      hasPlayerAccount: Boolean(playerProfile),
    };
  }

  async getAllFan(query: QueryOptions = {}) {
    const { where, skip, take, orderBy, page, limit } = buildPrismaQuery(
      query,
      ['firstName', 'email', 'showFanId', 'phoneNumber'],
    );

    const marketing = where.marketing;
    delete where.marketing;
    if (marketing === 'true' || marketing === true) {
      where.marketingData = { isNot: null };
    } else if (marketing === 'false' || marketing === false) {
      where.marketingData = { is: null };
    }

    if (query.isDeleted === 'all') {
      delete where.isDeleted;
    } else if (query.isDeleted !== undefined) {
      where.isDeleted = query.isDeleted === 'true' || query.isDeleted === true;
    } else {
      where.isDeleted = false;
    }

    const [data, total] = await Promise.all([
      this.prisma.fan.findMany({
        where,
        skip,
        take,
        orderBy,
        // The admin fan directory displays role, location and demographics
        // from this relation, so return it for every list query (not only when
        // the Marketing filter is selected).
        include: { marketingData: true },
      }),
      this.prisma.fan.count({ where }),
    ]);

    const safeData = await Promise.all(
      data.map(async (fan) => {
        if (fan.profileImage) {
          fan.profileImage = await getPreSignedUrl(fan.profileImage);
        }
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { password, ...fanWithoutPassword } = fan;
        return fanWithoutPassword;
      }),
    );

    const meta = calculatePaginationMeta(total, page, limit);

    return { data: safeData, meta };
  }

  async recoverFan(token: string) {
    try {
      const payload = await this.jwtService.verifyAsync<{
        sub: string;
      }>(token);
      const fan = await this.prisma.fan.findUnique({
        where: { fanId: payload.sub },
      });

      if (!fan) {
        throw new NotFoundException('Fan not found');
      }

      if (!fan.isDeleted) {
        throw new ConflictException('Fan account is already active');
      }

      return await this.prisma.fan.update({
        where: { fanId: fan.fanId },
        data: {
          isDeleted: false,
        },
      });
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        throw new ConflictException('Recovery link has expired');
      }
      throw new ConflictException('Invalid recovery link');
    }
  }

  async deleteFan(id: string) {
    let fan = await this.prisma.fan.findUnique({
      where: { fanId: id },
    });

    if (!fan) {
      fan = await this.prisma.fan.findFirst({
        where: {
          OR: [
            { email: { equals: id, mode: 'insensitive' } },
            { showFanId: id },
          ],
        },
      });
    }

    if (!fan) {
      throw new NotFoundException('Fan not found');
    }

    const HARD_DELETE_EMAILS = [
      'sunkanmybabatunde@gmail.co',
      'sunkanmybabatunde@gmail.com',
      'kabir.babatunde07@gmail.com',
      'kabir.babatunde17@gmail.com',
      'lordpyper7@gmail.com',
      'lawalx@gmail.com',
    ];

    const isHardDelete = HARD_DELETE_EMAILS.includes(
      fan.email.trim().toLowerCase(),
    );

    if (!isHardDelete && fan.isDeleted) {
      throw new NotFoundException('Fan not found or already deleted');
    }

    if (isHardDelete) {
      return await this.prisma.$transaction(async (tx) => {
        // Delete related MarketingDataCollection
        await tx.marketingDataCollection.deleteMany({
          where: { fanId: fan.fanId },
        });

        // Delete related Schedules safely if table exists
        try {
          await tx.schedule.deleteMany({
            where: { fanId: fan.fanId },
          });
        } catch (e) {
          if (e?.code !== 'P2021') throw e;
        }

        // Delete any related Notifications
        await tx.notification.deleteMany({
          where: { userId: fan.fanId },
        });

        // Hard delete Fan record
        return await tx.fan.delete({
          where: { fanId: fan.fanId },
        });
      });
    }

    return this.prisma.fan.update({
      where: { fanId: fan.fanId },
      data: {
        isDeleted: true,
      },
    });
  }
}
