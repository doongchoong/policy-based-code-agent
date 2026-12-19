package sample.order;

public class OrderController {
    private final OrderService service;

    public OrderController(OrderService service) {
        this.service = service;
    }

    public void cancel(CancelRequest req) {
        service.cancelOrder(req.getOrdNo());
    }
}
