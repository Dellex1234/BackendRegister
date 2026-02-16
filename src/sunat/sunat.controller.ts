import { Controller, Get, Query, HttpCode, HttpStatus, BadRequestException, Post, Body, Res, Param, InternalServerErrorException, Logger, NotFoundException, GatewayTimeoutException } from '@nestjs/common';
import { Response } from 'express';
import { SunatService } from './sunat.service';

@Controller('sunat')
export class SunatController {
  private readonly logger = new Logger(SunatController.name);

  constructor(private readonly sunatService: SunatService) { }

  @Get('facturas')
  @HttpCode(HttpStatus.OK)
  async getFacturas(
    @Query('periodoInicio') periodoInicio: string,
    @Query('periodoFin') periodoFin: string,
    @Query('ruc') ruc: string,
    @Query('usuario') usuario: string,
    @Query('claveSol') claveSol: string,
  ): Promise<{
    success: boolean;
    periodoInicio: string;
    periodoFin: string;
    resultados: Array<{
      periodo: string;
      contenido: any[];
    }>;
    errores?: Array<{ periodo: string; error: string }>;
  }> {
    try {
      // Validaciones de entrada
      if (!periodoInicio || !periodoFin) {
        throw new BadRequestException('Los parámetros periodoInicio y periodoFin son requeridos');
      }

      if (!/^\d{6}$/.test(periodoInicio)) {
        throw new BadRequestException('periodoInicio debe tener formato YYYYMM (ej: 202501)');
      }

      if (!/^\d{6}$/.test(periodoFin)) {
        throw new BadRequestException('periodoFin debe tener formato YYYYMM (ej: 202512)');
      }

      if (periodoInicio > periodoFin) {
        throw new BadRequestException('periodoInicio debe ser menor o igual a periodoFin');
      }

      if (!ruc || !usuario || !claveSol) {
        throw new BadRequestException('Faltan credenciales SUNAT (ruc, usuario, claveSol)');
      }

      if (!/^\d{11}$/.test(ruc)) {
        throw new BadRequestException('RUC debe tener 11 dígitos');
      }

      this.logger.log(`Solicitando facturas para período ${periodoInicio}-${periodoFin} - RUC: ${ruc}`);

      const resultados = await this.sunatService.obtenerReportesPorRango(
        periodoInicio,
        periodoFin,
        ruc,
        usuario,
        claveSol
      );

      // Filtrar periodos con error
      const periodosConError = resultados.filter(r => r.contenido.length === 0);
      const periodosExitosos = resultados.filter(r => r.contenido.length > 0);

      this.logger.log(`Reportes obtenidos: ${periodosExitosos.length} exitosos, ${periodosConError.length} con errores`);

      return {
        success: true,
        periodoInicio,
        periodoFin,
        resultados,
        errores: periodosConError.length > 0 
          ? periodosConError.map(p => ({ periodo: p.periodo, error: 'No se pudo obtener datos para este período' }))
          : undefined
      };

    } catch (error) {
      this.logger.error(`Error en getFacturas: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al obtener facturas de SUNAT: ${error.message}`
      );
    }
  }

  @Post('descargar-xml')
  async descargarXmlPorScript(@Body() body: { 
    rucEmisor: string; 
    serie: string; 
    numero: string; 
    ruc: string; 
    usuario_sol: string; 
    clave_sol: string; 
    timeoutMs?: number;
  }) {
    try {
      const { rucEmisor, serie, numero, ruc, usuario_sol, clave_sol, timeoutMs } = body;
      
      // Validaciones
      const errores = [];
      if (!rucEmisor) errores.push('rucEmisor');
      if (!serie) errores.push('serie');
      if (!numero) errores.push('numero');
      if (!ruc) errores.push('ruc');
      if (!usuario_sol) errores.push('usuario_sol');
      if (!clave_sol) errores.push('clave_sol');

      if (errores.length > 0) {
        throw new BadRequestException(`Faltan parámetros requeridos: ${errores.join(', ')}`);
      }

      if (!/^\d{11}$/.test(rucEmisor) || !/^\d{11}$/.test(ruc)) {
        throw new BadRequestException('RUC debe tener 11 dígitos');
      }

      this.logger.log(`Encolando scraping para ${rucEmisor} - ${serie}-${numero}`);

      const resultado = await this.sunatService.encolarScraping({ 
        rucEmisor, 
        serie, 
        numero, 
        ruc, 
        usuario_sol, 
        clave_sol,
        timeoutMs 
      });

      return resultado;

    } catch (error) {
      this.logger.error(`Error en descargarXmlPorScript: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al encolar descarga de XML: ${error.message}`
      );
    }
  }

  @Get('job/:id')
  async getJobStatus(@Param('id') id: string) {
    try {
      if (!id) {
        throw new BadRequestException('ID de trabajo es requerido');
      }

      this.logger.log(`Consultando estado del job: ${id}`);
      
      const resultado = await this.sunatService.getJobStatus(id);
      
      if (!resultado) {
        throw new NotFoundException(`Trabajo con ID ${id} no encontrado`);
      }

      return resultado;

    } catch (error) {
      this.logger.error(`Error en getJobStatus: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException(
        `Error al consultar estado del trabajo: ${error.message}`
      );
    }
  }

  @Post('limpiar-cola')
  @HttpCode(HttpStatus.OK)
  async limpiarCola() {
    try {
      this.logger.log('Solicitando limpieza de cola de scraping');
      
      const resultado = await this.sunatService.vaciarCola();
      
      return resultado;

    } catch (error) {
      this.logger.error(`Error en limpiarCola: ${error.message}`, error.stack);
      
      throw new InternalServerErrorException(
        `Error al limpiar cola de scraping: ${error.message}`
      );
    }
  }

  @Post('validar-credenciales')
  async validarCredenciales(@Body() body: { ruc: string; usuario: string; claveSol: string }) {
    try {
      const { ruc, usuario, claveSol } = body;
      
      this.logger.log(`Validando credenciales para RUC: ${ruc}`);
      
      // Validaciones
      if (!ruc || !usuario || !claveSol) {
        throw new BadRequestException('Faltan credenciales (ruc, usuario, claveSol)');
      }

      if (!/^\d{11}$/.test(ruc)) {
        return { 
          valido: false, 
          mensaje: 'RUC debe tener 11 dígitos',
          error: 'FORMATO_INVALIDO'
        };
      }

      const resultado = await this.sunatService.validarCredencialesConScript(
        ruc,
        usuario,
        claveSol
      );
      
      this.logger.log(`Validación completada: ${resultado.success ? 'VÁLIDAS' : 'INVÁLIDAS'}`);
      
      return {
        valido: resultado.success,
        mensaje: resultado.mensaje,
        ...(resultado.error && { error: resultado.error })
      };
      
    } catch (error) {
      this.logger.error(`Error en validación de credenciales: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException) {
        throw error;
      }
      
      return { 
        valido: false, 
        mensaje: 'Error interno al validar credenciales',
        error: 'ERROR_INTERNO'
      };
    }
  }

  @Get('descargar-directo/:rucEmisor/:serie/:numero')
  async descargarXmlDirecto(
    @Param('rucEmisor') rucEmisor: string,
    @Param('serie') serie: string,
    @Param('numero') numero: string,
    @Query('ruc') ruc: string,
    @Query('usuario') usuario: string,
    @Query('clave') clave: string,
    @Res() res: Response
  ) {
    try {
      // Validaciones
      if (!rucEmisor || !serie || !numero || !ruc || !usuario || !clave) {
        throw new BadRequestException('Parámetros incompletos');
      }

      this.logger.log(`Descarga directa solicitada: ${rucEmisor}-${serie}-${numero}`);

      const resultado = await this.sunatService.descargarXmlConScript({
        rucEmisor,
        serie,
        numero,
        ruc,
        usuario_sol: usuario,
        clave_sol: clave,
        timeoutMs: 180000 // 3 minutos
      });

      // Determinar tipo de archivo a devolver
      const tipoArchivo = serie.toUpperCase().startsWith('E') ? 'xml' : 'pdf';
      const contenido = tipoArchivo === 'xml' 
        ? resultado.files.xml 
        : resultado.files.pdf;

      if (!contenido) {
        throw new NotFoundException(`No se pudo obtener archivo ${tipoArchivo}`);
      }

      const buffer = Buffer.from(contenido, 'base64');
      const contentType = tipoArchivo === 'xml' ? 'application/xml' : 'application/pdf';
      const filename = `${rucEmisor}-${serie}-${numero}.${tipoArchivo}`;

      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
      res.setHeader('Content-Length', buffer.length);

      return res.send(buffer);

    } catch (error) {
      this.logger.error(`Error en descarga directa: ${error.message}`, error.stack);
      
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      
      if (error.message.includes('timeout') || error.message.includes('Timeout')) {
        throw new GatewayTimeoutException('Tiempo de espera agotado en la descarga');
      }
      
      throw new InternalServerErrorException(`Error en descarga: ${error.message}`);
    }
  }
}